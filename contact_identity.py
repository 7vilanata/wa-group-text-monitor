"""Resolve WAHA sender variants without treating names as global identifiers."""

import re
import unicodedata


PHONE_ID = re.compile(r"\+?([1-9][0-9]{6,14})(?::[0-9]+)?@(?:c\.us|s\.whatsapp\.net)", re.IGNORECASE)
# Untyped numeric IDs can also be LIDs. Keep the existing Indonesian form and
# require an explicit '+' for other untyped international phone numbers.
BARE_PHONE_ID = re.compile(r"(62[0-9]{5,13}|\+[1-9][0-9]{6,14})(?::[0-9]+)?")
CONTACT_ID = re.compile(r"\+?[0-9]+(?::[0-9]+)?(?:@(?:c\.us|s\.whatsapp\.net|lid))?", re.IGNORECASE)


def canonical_phone_id(value):
    value = str(value or "").strip()
    match = PHONE_ID.fullmatch(value) or BARE_PHONE_ID.fullmatch(value)
    return f"{match[1].lstrip('+')}@c.us" if match else None


def contact_name_key(value):
    return " ".join(unicodedata.normalize("NFKC", str(value or "")).casefold().split())


def has_contact_name(value):
    name = contact_name_key(value)
    return bool(name and name not in {"unknown", "-"} and not CONTACT_ID.fullmatch(name))


def upsert_contact(conn, wa_contact_id, display_name, now, *, update_name=True):
    existing = conn.execute("SELECT * FROM contacts WHERE wa_contact_id = ?", (wa_contact_id,)).fetchone()
    name = str(display_name or wa_contact_id).strip()
    phone_id = canonical_phone_id(wa_contact_id)
    phone_number = phone_id.split("@")[0] if phone_id else None
    if existing:
        if not has_contact_name(name) or (not update_name and has_contact_name(existing["display_name"])):
            name = existing["display_name"]
        conn.execute(
            "UPDATE contacts SET display_name = ?, phone_number = COALESCE(?, phone_number), updated_at = ? WHERE id = ?",
            (name, phone_number, now, existing["id"]),
        )
    else:
        conn.execute(
            "INSERT INTO contacts (wa_contact_id, display_name, phone_number, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
            (wa_contact_id, name, phone_number, now, now),
        )
    return conn.execute("SELECT * FROM contacts WHERE wa_contact_id = ?", (wa_contact_id,)).fetchone()


def remember_contact_alias(conn, group_id, source_id, target, reason, now):
    """Keep the original contact for audit and move only this group's messages."""
    if source_id == target["wa_contact_id"] or not CONTACT_ID.fullmatch(source_id):
        return 0
    source_phone = canonical_phone_id(source_id)
    if source_phone and source_phone != target["wa_contact_id"]:
        return 0
    existing = conn.execute(
        "SELECT contact_id FROM contact_aliases WHERE group_id = ? AND wa_contact_id = ?",
        (group_id, source_id),
    ).fetchone()
    if existing and existing["contact_id"] != target["id"]:
        return 0
    conn.execute(
        """
        INSERT INTO contact_aliases (group_id, wa_contact_id, contact_id, reason, created_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(group_id, wa_contact_id) DO NOTHING
        """,
        (group_id, source_id, target["id"], reason, now),
    )
    return conn.execute(
        """
        UPDATE messages SET sender_id = ?
        WHERE group_id = ? AND sender_id IN (SELECT id FROM contacts WHERE wa_contact_id = ?)
        """,
        (target["id"], group_id, source_id),
    ).rowcount


def plan_contact_repairs(conn, group_id=None):
    where = "WHERE messages.group_id = ?" if group_id is not None else ""
    rows = conn.execute(
        f"""
        SELECT messages.group_id, contacts.id, contacts.wa_contact_id,
               contacts.display_name, contacts.phone_number, COUNT(*) AS message_count
        FROM messages JOIN contacts ON contacts.id = messages.sender_id
        {where}
        GROUP BY messages.group_id, contacts.id
        """,
        (group_id,) if group_id is not None else (),
    ).fetchall()
    phone_candidates = {}
    for row in rows:
        phone_id = canonical_phone_id(row["wa_contact_id"])
        if phone_id and has_contact_name(row["display_name"]):
            key = (row["group_id"], contact_name_key(row["display_name"]))
            phone_candidates.setdefault(key, set()).add(phone_id)

    repairs = []
    ambiguous = unresolved = 0
    for row in rows:
        source_id = row["wa_contact_id"]
        target_id = canonical_phone_id(source_id)
        reason = "phone_id"
        if not target_id:
            if not CONTACT_ID.fullmatch(source_id) or not has_contact_name(row["display_name"]):
                continue
            candidates = phone_candidates.get((row["group_id"], contact_name_key(row["display_name"])), set())
            if len(candidates) > 1:
                ambiguous += 1
                continue
            if not candidates:
                unresolved += 1
                continue
            target_id = next(iter(candidates))
            reason = "group_name"
        if source_id == target_id and row["phone_number"] == target_id.split("@")[0]:
            continue
        repairs.append({**dict(row), "target_id": target_id, "reason": reason})
    return {"repairs": repairs, "ambiguous": ambiguous, "unresolved": unresolved}


def apply_contact_repairs(conn, plan, now):
    moved_messages = linked_contacts = 0
    for repair in plan["repairs"]:
        target = upsert_contact(conn, repair["target_id"], repair["display_name"], now, update_name=False)
        moved = remember_contact_alias(
            conn, repair["group_id"], repair["wa_contact_id"], target, repair["reason"], now
        )
        moved_messages += moved
        linked_contacts += bool(moved)
    return {
        "linked_contacts": linked_contacts,
        "moved_messages": moved_messages,
        "ambiguous": plan["ambiguous"],
        "unresolved": plan["unresolved"],
    }


def resolve_sender_contact(conn, parsed, group_id, now):
    sender_id = parsed["sender_id"]
    phone_id = canonical_phone_id(sender_id)
    if not phone_id:
        alias = conn.execute(
            """
            SELECT contacts.wa_contact_id
            FROM contact_aliases JOIN contacts ON contacts.id = contact_aliases.contact_id
            WHERE contact_aliases.group_id = ? AND contact_aliases.wa_contact_id = ?
            """,
            (group_id, sender_id),
        ).fetchone()
        if alias:
            phone_id = alias["wa_contact_id"]
    sender = upsert_contact(conn, phone_id or sender_id, parsed["sender_name"], now)
    if phone_id:
        for source_id in parsed["sender_aliases"]:
            remember_contact_alias(conn, group_id, source_id, sender, "payload_phone", now)
    return sender
