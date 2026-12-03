import contextlib
import io
import json
import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import app
from contact_identity import apply_contact_repairs, canonical_phone_id, plan_contact_repairs


class PhoneIdentityTests(unittest.TestCase):
    def test_phone_variants_use_one_phone_identifier(self):
        for value in ["628111000001", "628111000001@c.us", "628111000001:34@c.us", "628111000001:34@s.whatsapp.net"]:
            with self.subTest(value=value):
                self.assertEqual(canonical_phone_id(value), "628111000001@c.us")

    def test_lid_and_non_phone_identifiers_are_not_guessed_from_digits(self):
        for value in ["628111000001@lid", "234560000001@lid", "628111000001@g.us", "628111000001:abc@c.us", "unknown"]:
            with self.subTest(value=value):
                self.assertIsNone(canonical_phone_id(value))

    def test_international_phone_ids_normalize_to_a_number_without_device_suffix(self):
        for number in ["601112220001", "6591234001", "491512340001", "447700900001", "14155550100"]:
            for value in [f"{number}@c.us", f"{number}@s.whatsapp.net", f"{number}:34@s.whatsapp.net", f"+{number}"]:
                with self.subTest(value=value):
                    self.assertEqual(canonical_phone_id(value), f"{number}@c.us")

    def test_untyped_numeric_ids_and_malformed_phone_numbers_are_not_phone_candidates(self):
        for value in [
            "234560000001", "247342905217045", "491512340001", "601112220001@lid",
            "0123456789@c.us", "123@c.us", "1234567890123456@s.whatsapp.net",
            "491512340001:abc@c.us", "+491512340001@lid",
        ]:
            with self.subTest(value=value):
                self.assertIsNone(canonical_phone_id(value))

    def test_engine_specific_fields_identify_the_sender(self):
        examples = [
            {"author": "628111000001:34@s.whatsapp.net"},
            {"sender": {"id": "628111000001@c.us"}},
            {"_data": {"key": {"participant": "234560000001@lid", "participantAlt": "628111000001@s.whatsapp.net"}}},
            {"participant": "234560000001@lid", "_data": {"Info": {"Sender": "234560000001@lid", "SenderAlt": "628111000001@s.whatsapp.net", "PushName": "Ayu"}}},
        ]
        for fields in examples:
            with self.subTest(fields=fields):
                parsed = app.extract_waha_message({"payload": {"id": "engine-test", "from": "12345@g.us", "body": "hello", **fields}})
                self.assertEqual(parsed["sender_id"], "628111000001@c.us")
                self.assertNotIn("12345@g.us", parsed["sender_aliases"])

    def test_recipient_and_quoted_message_do_not_supply_the_sender_number(self):
        parsed = app.extract_waha_message({"payload": {
            "id": "quoted-test", "from": "12345@g.us", "author": "234560000001@lid", "body": "hello",
            "to": "628111000002@c.us",
            "replyTo": {"participant": "628111000003@c.us"},
        }})
        self.assertEqual(parsed["sender_id"], "234560000001@lid")

    def test_explicit_author_phone_takes_priority_over_other_phone_fields(self):
        parsed = app.extract_waha_message({"payload": {
            "id": "author-test", "from": "12345@g.us", "author": "628111000001@c.us", "body": "hello",
            "_data": {"Info": {"SenderAlt": "628111000002@s.whatsapp.net"}},
        }})
        self.assertEqual(parsed["sender_id"], "628111000001@c.us")


class ContactRepairTests(unittest.TestCase):
    def setUp(self):
        self.temporary_dir = tempfile.TemporaryDirectory(prefix="contact-identity-test-")
        self.addCleanup(self.temporary_dir.cleanup)
        self.data_dir = Path(self.temporary_dir.name)
        self.patches = [patch.object(app, "DATA_DIR", self.data_dir), patch.object(app, "DB_PATH", self.data_dir / "app.db")]
        for item in self.patches:
            item.start()
            self.addCleanup(item.stop)
        with contextlib.redirect_stdout(io.StringIO()):
            app.init_db()
        self.message_number = 0

    def seed(self, wa_contact_id, name="Ayu", group="12345@g.us"):
        self.message_number += 1
        now = "2026-11-25T01:00:00+00:00"
        with app.db() as conn:
            conn.execute(
                "INSERT OR IGNORE INTO groups (wa_chat_id, name, created_at, updated_at) VALUES (?, ?, ?, ?)",
                (group, group, now, now),
            )
            conn.execute(
                "INSERT OR IGNORE INTO contacts (wa_contact_id, display_name, phone_number, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
                (wa_contact_id, name, wa_contact_id.split("@")[0], now, now),
            )
            group_id = conn.execute("SELECT id FROM groups WHERE wa_chat_id = ?", (group,)).fetchone()["id"]
            contact_id = conn.execute("SELECT id FROM contacts WHERE wa_contact_id = ?", (wa_contact_id,)).fetchone()["id"]
            raw = json.dumps({"sender_id": wa_contact_id, "sender_name": name, "body": f"message {self.message_number}"})
            conn.execute(
                """INSERT INTO messages (wa_message_id, group_id, sender_id, body, wa_timestamp, received_at, raw_payload, created_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
                (f"legacy-{self.message_number}", group_id, contact_id, f"message {self.message_number}", now, now, raw, now),
            )
        return group_id, contact_id

    def repair(self):
        with app.db() as conn:
            return apply_contact_repairs(conn, plan_contact_repairs(conn), app.utc_now())

    def send(self, author, name="Ayu", group="12345@g.us", **extra):
        self.message_number += 1
        return app.upsert_message({"payload": {
            "id": f"incoming-{self.message_number}", "from": group, "author": author,
            "notifyName": name, "body": f"incoming message {self.message_number}", **extra,
        }})

    def active_senders(self, group_id):
        with app.db() as conn:
            return [row["wa_contact_id"] for row in conn.execute(
                """SELECT DISTINCT contacts.wa_contact_id FROM messages JOIN contacts ON contacts.id = messages.sender_id
                   WHERE messages.group_id = ? ORDER BY contacts.wa_contact_id""", (group_id,)
            )]

    def test_historical_phone_device_and_lid_merge_without_losing_messages(self):
        group_id, _ = self.seed("628111000001@c.us")
        self.seed("628111000001:34@s.whatsapp.net")
        self.seed("234560000001@lid", "  AYU  ")
        with app.db() as conn:
            before = [tuple(row) for row in conn.execute(
                "SELECT id, wa_message_id, body, wa_timestamp, received_at, raw_payload, created_at FROM messages ORDER BY id"
            )]
        report = self.repair()
        self.assertEqual(report["moved_messages"], 2)
        self.assertEqual(self.active_senders(group_id), ["628111000001@c.us"])
        with app.db() as conn:
            after = [tuple(row) for row in conn.execute(
                "SELECT id, wa_message_id, body, wa_timestamp, received_at, raw_payload, created_at FROM messages ORDER BY id"
            )]
            self.assertEqual(before, after)
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM contacts").fetchone()[0], 3)
            self.assertEqual(conn.execute("PRAGMA foreign_key_check").fetchall(), [])
        self.assertEqual(self.repair()["moved_messages"], 0)

    def test_device_number_alone_supplies_the_phone_without_a_name_match(self):
        group_id, _ = self.seed("628111000001:34@c.us", "Unknown")
        self.repair()
        self.assertEqual(self.active_senders(group_id), ["628111000001@c.us"])

    def test_two_valid_numbers_with_same_name_are_not_merged(self):
        group_id, _ = self.seed("628111000001@c.us")
        self.seed("628111000002@c.us")
        self.seed("234560000001@lid")
        report = self.repair()
        self.assertEqual(report["ambiguous"], 1)
        self.assertEqual(report["moved_messages"], 0)
        self.assertEqual(len(self.active_senders(group_id)), 3)

    def test_same_name_in_other_groups_does_not_supply_a_phone(self):
        self.seed("628111000001@c.us")
        other_group, _ = self.seed("234560000001@lid", group="67890@g.us")
        self.assertEqual(self.repair()["unresolved"], 1)
        self.assertEqual(self.active_senders(other_group), ["234560000001@lid"])

    def test_aliases_are_scoped_to_the_group(self):
        first_group, _ = self.seed("628111000001@c.us")
        self.seed("234560000001@lid")
        second_group, _ = self.seed("628111000002@c.us", group="67890@g.us")
        self.seed("234560000001@lid", group="67890@g.us")
        self.repair()
        self.assertEqual(self.active_senders(first_group), ["628111000001@c.us"])
        self.assertEqual(self.active_senders(second_group), ["628111000002@c.us"])

    def test_lid_starting_with_62_still_uses_the_known_phone(self):
        group_id, _ = self.seed("628111000001@c.us")
        self.seed("629999000001@lid")
        self.repair()
        self.assertEqual(self.active_senders(group_id), ["628111000001@c.us"])

    def test_unknown_and_group_identifiers_are_not_merged_by_name(self):
        group_id, _ = self.seed("628111000001@c.us")
        self.seed("unknown")
        self.seed("12345@g.us")
        self.repair()
        self.assertEqual(len(self.active_senders(group_id)), 3)

    def test_new_phone_repairs_older_messages_and_remembers_the_alias_after_name_changes(self):
        first = self.send("234560000001@lid")
        self.send("628111000001@c.us")
        self.send("234560000001@lid", name="Ayu Baru")
        self.assertEqual(self.active_senders(first["group_id"]), ["628111000001@c.us"])
        with app.db() as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM messages").fetchone()[0], 3)
            self.assertEqual(conn.execute("SELECT display_name FROM contacts WHERE wa_contact_id = '628111000001@c.us'").fetchone()[0], "Ayu Baru")

    def test_payload_phone_maps_a_lid_even_when_the_names_differ(self):
        first = self.send("234560000001@lid", name="Nama Lama")
        self.send("234560000001@lid", name="Nama Baru", _data={"Info": {"SenderAlt": "628111000001@s.whatsapp.net"}})
        self.assertEqual(self.active_senders(first["group_id"]), ["628111000001@c.us"])

    def test_international_history_merges_and_preserves_every_message(self):
        for index, number in enumerate(["601112220001", "6591234001", "491512340001"]):
            group = f"international-{index}@g.us"
            group_id, _ = self.seed(f"{number}@s.whatsapp.net", group=group)
            self.seed(f"{number}:34@c.us", group=group)
            self.seed(f"23456000000{index}@lid", group=group)
            with app.db() as conn:
                before = [tuple(row) for row in conn.execute(
                    "SELECT id, body, wa_timestamp, raw_payload FROM messages WHERE group_id = ? ORDER BY id", (group_id,)
                )]
            self.repair()
            self.assertEqual(self.active_senders(group_id), [f"{number}@c.us"])
            with app.db() as conn:
                after = [tuple(row) for row in conn.execute(
                    "SELECT id, body, wa_timestamp, raw_payload FROM messages WHERE group_id = ? ORDER BY id", (group_id,)
                )]
                self.assertEqual(before, after)
                self.assertEqual(conn.execute("PRAGMA foreign_key_check").fetchall(), [])

    def test_international_payload_phone_repairs_lid_and_future_name_changes(self):
        first = self.send("234560000001@lid", name="Nama Lama")
        self.send("234560000001@lid", _data={"Info": {"SenderAlt": "601112220001@s.whatsapp.net"}})
        self.send("234560000001@lid", name="Nama Baru")
        self.assertEqual(self.active_senders(first["group_id"]), ["601112220001@c.us"])
        with app.db() as conn:
            self.assertEqual(conn.execute("SELECT display_name FROM contacts WHERE wa_contact_id = '601112220001@c.us'").fetchone()[0], "Nama Baru")

    def test_different_indonesian_and_international_numbers_remain_ambiguous(self):
        group_id, _ = self.seed("628111000001@c.us")
        self.seed("601112220001@c.us")
        self.seed("234560000001@lid")
        report = self.repair()
        self.assertEqual(report["ambiguous"], 1)
        self.assertEqual(report["moved_messages"], 0)
        self.assertEqual(len(self.active_senders(group_id)), 3)

    def test_missing_name_does_not_replace_the_existing_name_with_a_number(self):
        self.send("628111000001@c.us", name="Ayu")
        self.send("628111000001:34@s.whatsapp.net", name=None)
        with app.db() as conn:
            self.assertEqual(conn.execute("SELECT display_name FROM contacts WHERE wa_contact_id = '628111000001@c.us'").fetchone()[0], "Ayu")

    def test_message_replay_still_deduplicates(self):
        payload = {"payload": {"id": "same-id", "from": "12345@g.us", "author": "628111000001:34@c.us", "body": "hello"}}
        first = app.upsert_message(payload)
        second = app.upsert_message(payload)
        self.assertEqual(first["status"], "stored")
        self.assertEqual(second, {"status": "duplicate", "message_id": first["message_id"]})
        with app.db() as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM messages").fetchone()[0], 1)

    def test_member_api_and_legacy_sender_filter_use_the_repaired_contact(self):
        group_id, _ = self.seed("628111000001@c.us")
        _, old_contact_id = self.seed("234560000001@lid")
        self.repair()
        handler = object.__new__(app.AppHandler)
        responses = []
        handler.send_json = lambda status, payload: responses.append((status, payload))
        handler.api_contacts({"group_id": [str(group_id)]})
        self.assertEqual(responses[0][0], 200)
        self.assertEqual([row["wa_contact_id"] for row in responses[0][1]["contacts"]], ["628111000001@c.us"])
        messages = handler.load_group_messages(group_id, {"sender_id": [str(old_contact_id)]})
        self.assertEqual(len(messages), 2)
        self.assertTrue(all(message["wa_contact_id"] == "628111000001@c.us" for message in messages))

    def prepare_startup_migration(self):
        with app.db() as conn:
            conn.execute("DELETE FROM app_migrations WHERE name = ?", (app.CONTACT_IDENTITY_MIGRATION,))

    def test_startup_creates_a_restorable_backup_and_runs_only_once(self):
        group_id, original_id = self.seed("628111000001:34@s.whatsapp.net")
        self.prepare_startup_migration()
        with contextlib.redirect_stdout(io.StringIO()):
            app.init_db()
        self.assertEqual(self.active_senders(group_id), ["628111000001@c.us"])
        backups = list((self.data_dir / "backups").glob("*.sqlite3"))
        self.assertEqual(len(backups), 1)
        with contextlib.closing(sqlite3.connect(backups[0])) as backup:
            self.assertEqual(backup.execute("SELECT sender_id FROM messages").fetchone()[0], original_id)
            self.assertEqual(backup.execute("PRAGMA integrity_check").fetchone()[0], "ok")
        with contextlib.redirect_stdout(io.StringIO()):
            app.init_db()
        self.assertEqual(list((self.data_dir / "backups").glob("*.sqlite3")), backups)

    def test_upgrade_from_database_without_identity_tables(self):
        group_id, _ = self.seed("628111000001:34@s.whatsapp.net")
        with app.db() as conn:
            conn.execute("DROP TABLE contact_aliases")
            conn.execute("DROP TABLE app_migrations")
        with contextlib.redirect_stdout(io.StringIO()):
            app.init_db()
        self.assertEqual(self.active_senders(group_id), ["628111000001@c.us"])

    def test_international_migration_runs_after_indonesian_migration_and_keeps_vinci_unchanged(self):
        foreign_group, original_id = self.seed("601112220001@s.whatsapp.net")
        self.seed("234560000001@lid")
        vinci_group, _ = self.seed("628111000001@c.us", "Vinci", "vinci@g.us")
        self.seed("628111000002@c.us", "Vinci", "vinci@g.us")
        self.seed("234560000002@lid", "Vinci", "vinci@g.us")
        with app.db() as conn:
            before_vinci = [tuple(row) for row in conn.execute("SELECT * FROM messages WHERE group_id = ? ORDER BY id", (vinci_group,))]
            conn.execute("DELETE FROM app_migrations")
            conn.execute(
                "INSERT INTO app_migrations (name, applied_at, details) VALUES (?, ?, ?)",
                ("contact_identity_20261203", app.utc_now(), '{"moved_messages": 1}'),
            )
        with contextlib.redirect_stdout(io.StringIO()):
            app.init_db()
        self.assertEqual(self.active_senders(foreign_group), ["601112220001@c.us"])
        self.assertEqual(len(self.active_senders(vinci_group)), 3)
        with app.db() as conn:
            self.assertEqual(before_vinci, [tuple(row) for row in conn.execute("SELECT * FROM messages WHERE group_id = ? ORDER BY id", (vinci_group,))])
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM contact_aliases WHERE group_id = ?", (vinci_group,)).fetchone()[0], 0)
            self.assertEqual({row["name"] for row in conn.execute("SELECT name FROM app_migrations")}, {"contact_identity_20261203", app.CONTACT_IDENTITY_MIGRATION})
            report = json.loads(conn.execute("SELECT details FROM app_migrations WHERE name = ?", (app.CONTACT_IDENTITY_MIGRATION,)).fetchone()[0])
            self.assertEqual(report["ambiguous"], 1)
            self.assertEqual(report["moved_messages"], 2)
        backups = list((self.data_dir / "backups").glob("*.sqlite3"))
        self.assertEqual(len(backups), 1)
        with contextlib.closing(sqlite3.connect(backups[0])) as backup:
            self.assertEqual(backup.execute("SELECT sender_id FROM messages WHERE group_id = ? ORDER BY id", (foreign_group,)).fetchone()[0], original_id)
        with contextlib.redirect_stdout(io.StringIO()):
            app.init_db()
        self.assertEqual(list((self.data_dir / "backups").glob("*.sqlite3")), backups)

    def test_failed_startup_repair_rolls_back_message_changes_and_aliases(self):
        group_id, original_id = self.seed("628111000001:34@s.whatsapp.net")
        self.prepare_startup_migration()

        def fail_after_changes(conn, plan, now):
            apply_contact_repairs(conn, plan, now)
            raise RuntimeError("simulated failure")

        with patch.object(app, "apply_contact_repairs", side_effect=fail_after_changes):
            with self.assertRaisesRegex(RuntimeError, "simulated failure"):
                app.migrate_contact_identities()
        with app.db() as conn:
            self.assertEqual(conn.execute("SELECT sender_id FROM messages WHERE group_id = ?", (group_id,)).fetchone()[0], original_id)
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM contact_aliases").fetchone()[0], 0)
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM app_migrations").fetchone()[0], 0)


if __name__ == "__main__":
    unittest.main()
