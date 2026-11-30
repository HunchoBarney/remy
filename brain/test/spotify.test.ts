import assert from "node:assert/strict";
import { test } from "node:test";
import { confirmedPlayback, trackURI } from "../src/spotify.ts";

test("an open.spotify.com track page becomes its track URI", () => {
  const id = "4uLU6hMCjMI75M1A2tKUQC";
  assert.equal(trackURI(`https://open.spotify.com/track/${id}`), `spotify:track:${id}`);
  assert.equal(trackURI(`https://open.spotify.com/intl-de/track/${id}?si=abc`), `spotify:track:${id}`);
  assert.equal(trackURI(`open.spotify.com/track/${id}/`), `spotify:track:${id}`);
});

test("anything else is not a track", () => {
  const id = "4uLU6hMCjMI75M1A2tKUQC";
  for (const url of [
    undefined, "", "spotify:track:" + id,
    `https://open.spotify.com/album/${id}`,
    `https://open.spotify.com/track/${id}X`,
    `https://open.spotify.com/track/${id.slice(1)}`,
    `https://evil.example/?u=open.spotify.com/track/${id}`,
    `https://open.spotify.com.evil.example/track/${id}`,
    `https://open.spotify.com/track/${id}"; do shell script "x`,
  ]) assert.equal(trackURI(url), undefined, String(url));
  assert.equal(trackURI(42 as unknown as string), undefined);
});

test("playback is confirmed through Spotify's remaster and featured-artist titles, never another version", () => {
  const verdict = (title: string) => `Spotify is playing “${title}” by The Beatles, which matches “Hey Jude”.`;
  for (const title of ["Hey Jude", "Hey Jude - Remastered 2015", "Hey Jude - 2009 Remaster", "Hey Jude (feat. Paul)", "Hey Jude [with John]"]) {
    assert.equal(confirmedPlayback(verdict(title), "Hey Jude", "The Beatles"), `Spotify is playing “${title}” by The Beatles.`, title);
  }
  for (const title of ["Hey Jude - Live", "Hey Jude - Remix", "Hey Jude (Acoustic)", "Hey Jude - Remastered 2015 - Live"]) {
    assert.equal(confirmedPlayback(verdict(title), "Hey Jude", "The Beatles"), undefined, title);
  }
});
