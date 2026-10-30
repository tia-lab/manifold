# 16-efficient-rooms — durable cursor, unread counts, digest and projection (live)

Pillar 3: re-orienting in a busy room is stateful but stateless to call — a durable per-member
cursor returns only-new items, a deterministic bounded digest summarises the room, and a projected
read omits bodies while the full text stays fetchable.

## Method (live)
One lead prompt: compose the crew team with room:true and launch:true, then post four messages to
the room (four distinct bodies, one long). A reader prompt makes w1 read only-new (twice), take the
digest, take a projected read (fields without body) and finally a full read from after:0.

## Success criteria (verify.ts)
1. room_cursors holds w1 row advanced to the newest message seq it read (all four posts).
2. The digest w1 printed is faithful and bounded: participants include the sender, messageCount and
   unread match the durable rows, recent is capped and every preview is a truncated literal prefix.
3. Nothing is hidden: a full room.read (after:0) printed all four messages with bodies, matching the
   durable room_messages count.
4. The projected read printed items WITHOUT body keys, and a second unreadOnly read printed no new
   items (the cursor did not rewind).
