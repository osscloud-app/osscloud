// Customer uploads in progress: at most `perRoom` at once per room and
// `total` across the service, and a room's bytes for the day (already sent
// plus arriving now) at most `dayBytes`. receiveUpload takes one file from a
// customer into the room's Chat channel within those limits.

import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { ContentError } from './blocks.mjs';
import { blockedFile } from './chat.mjs';

export function makeUploadLimits({ perRoom, total, dayBytes }) {
  const rooms = new Map();
  let all = 0;
  const fits = (roomId, bytes, usedToday) => usedToday + ((rooms.get(roomId) || {}).bytes || 0) + bytes <= dayBytes;
  return {
    // Whether `bytes` more fit in the room's day, `usedToday` being sent already.
    fits,
    // A place for one upload, or null when too many are going.
    start(roomId) {
      const r = rooms.get(roomId) || { count: 0, bytes: 0 };
      if (all >= total || r.count >= perRoom) return null;
      r.count += 1;
      all += 1;
      rooms.set(roomId, r);
      let mine = 0;
      let ended = false;
      return {
        // Counts `n` more bytes; false (nothing counted) when the day would be over.
        add(n, usedToday) {
          if (!fits(roomId, n, usedToday)) return false;
          mine += n;
          r.bytes += n;
          return true;
        },
        // Frees the place and its bytes.
        end() {
          if (ended) return;
          ended = true;
          r.bytes -= mine;
          r.count -= 1;
          all -= 1;
          if (!r.count) rooms.delete(roomId);
        },
      };
    },
  };
}

// A file from a customer's chat box: checked (name, size, the room's day,
// how many are on their way), held in a temporary file to know its size,
// sent to the room's Chat channel and removed here. The sent message back.
export async function receiveUpload(req, room, person, name, guest, { store, chat, limits, fileMax }) {
  const tooBig = () => Object.assign(new ContentError(`That file is over ${Math.round(fileMax / 1024 / 1024)} MB.`), { status: 413 });
  const tooMany = () => Object.assign(new ContentError('This room has had a lot of files today. Try again tomorrow, or ask the team.'), { status: 429 });
  if (blockedFile(name)) throw new ContentError('Programs and web pages can\'t be sent here. Put them in a .zip, or ask the team for another way.');
  if (Number(req.headers['content-length'] || 0) > fileMax) throw tooBig();
  const day = new Date().toISOString().slice(0, 10);
  const usedToday = () => { const c = store.get(room.id).chat_files; return c && c.day === day ? c.bytes : 0; };
  if (!limits.fits(room.id, Number(req.headers['content-length'] || 0), usedToday())) throw tooMany();
  const up = limits.start(room.id);
  if (!up) throw Object.assign(new ContentError('Several files are being sent right now. Try again in a moment.'), { status: 429 });
  const tmp = store.uploadPath(room.id, `${store.newFileId()}.part`);
  try {
    fs.mkdirSync(path.dirname(tmp), { recursive: true });
    let n = 0;
    await pipeline(req, async function* (src) {
      for await (const chunk of src) {
        n += chunk.length;
        if (n > fileMax) throw tooBig();
        if (!up.add(chunk.length, usedToday())) throw tooMany();
        yield chunk;
      }
    }, fs.createWriteStream(tmp, { mode: 0o600 }));
    if (!n) throw new ContentError('The file is empty.');
    const sent = await chat.sendFile(room, person, { stream: fs.createReadStream(tmp), name, size: n }, guest);
    store.edit(room.id, (x) => { x.chat_files = { day, bytes: (x.chat_files && x.chat_files.day === day ? x.chat_files.bytes : 0) + n }; });
    return sent;
  } finally {
    fs.rmSync(tmp, { force: true });
    up.end();
  }
}
