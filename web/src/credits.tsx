// Model credits the licences require. ACE Music v1 Flash Community License: "ACE Music" linked to
// https://acemusic.ai, legible and clickable, where users create or play music (provider cards
// and the song screen for an ACE provider; the footer as the credits line).
export const ACE_MUSIC_URL = "https://acemusic.ai";

export function AceMusicLink() {
  return <a href={ACE_MUSIC_URL} target="_blank" rel="noopener noreferrer">ACE Music</a>;
}
