// Style presets for the idea screen: the listener picks a musical style, so the language model only
// writes the words. Each preset's tags are sent to the provider as the draft's style (and later to
// the music model), so they are plain lowercase tag strings and never name an artist, band, song,
// label or brand. `vocal` is kept apart so an instrumental never asks for a voice.

import type { Kind } from "../api/provider";

export interface StylePreset {
  /** Stable kebab-case id: stored in the flow state, never shown. */
  id: string;
  label: string;
  /** Genre, mood, tempo feel and lead instruments; no vocal tag. */
  tags: string;
  /** Vocal type, appended for songs only. */
  vocal?: string;
}

export interface StyleGroup { genre: string; presets: StylePreset[] }

const p = (id: string, label: string, tags: string, vocal?: string): StylePreset =>
  vocal === undefined ? { id, label, tags } : { id, label, tags, vocal };

export const STYLE_GROUPS: StyleGroup[] = [
  {
    genre: "Pop",
    presets: [
      p("pop-synthpop", "Synth-pop", "synth-pop, bright, upbeat, punchy drums, shimmering synths", "clear female vocal"),
      p("pop-dance-pop", "Dance-pop", "dance-pop, euphoric, four-on-the-floor, big synth hooks, claps", "powerful female vocal"),
      p("pop-ballad", "Pop ballad", "pop ballad, heartfelt, slow, grand piano, soft strings, swelling chorus", "emotive male vocal"),
      p("pop-indie-pop", "Indie pop", "indie pop, sunny, mid-tempo, jangly guitars, bouncy bass, handclaps", "breezy female vocal"),
      p("pop-k-pop", "K-pop style", "k-pop, glossy, energetic, layered synths, hard-hitting beat, dramatic drops", "bright group vocals"),
      p("pop-bedroom-pop", "Bedroom pop", "bedroom pop, dreamy, laid-back, lo-fi guitar, soft drum machine, warm keys", "hushed male vocal"),
    ],
  },
  {
    genre: "Rock",
    presets: [
      p("rock-classic", "Classic rock", "classic rock, confident, driving mid-tempo, crunchy electric guitar, tonewheel organ", "gritty male vocal"),
      p("rock-hard", "Hard rock", "hard rock, loud, energetic, distorted riffs, pounding drums, guitar solo", "raspy male vocal"),
      p("rock-shoegaze", "Shoegaze", "shoegaze, hazy, mid-tempo, walls of fuzzy reverb guitar, washed-out drums", "dreamy buried female vocal"),
      p("rock-surf", "Surf rock", "surf rock, sunny, fast, twangy reverb guitar, tremolo picking, splashy drums", "cheerful male vocal"),
      p("rock-blues-rock", "Blues rock", "blues rock, swaggering, mid-tempo, overdriven slide guitar, stomping drums", "soulful gravelly vocal"),
      p("rock-psychedelic", "Psychedelic rock", "psychedelic rock, swirling, hypnotic, fuzz guitar, phaser, sitar drones", "airy male vocal"),
    ],
  },
  {
    genre: "Indie & Alternative",
    presets: [
      p("indie-rock", "Indie rock", "indie rock, wistful, mid-tempo, chiming guitars, steady drums, melodic bass", "earnest male vocal"),
      p("indie-dream-pop", "Dream pop", "dream pop, ethereal, slow, reverb guitars, lush synth pads, soft drums", "breathy female vocal"),
      p("indie-post-rock", "Post-rock", "post-rock, cinematic, slow build, tremolo guitars, crashing crescendos, no hurry"),
      p("indie-math-rock", "Math rock", "math rock, intricate, odd time signatures, tapped clean guitars, busy drums", "soft male vocal"),
      p("indie-folk-rock", "Indie folk-rock", "indie folk rock, warm, stomping, acoustic strums, banjo, kick drum, gang shouts", "hearty male vocal"),
      p("indie-grunge", "Grunge", "grunge, brooding, heavy, sludgy distorted guitars, quiet-loud dynamics", "strained male vocal"),
      p("indie-new-wave", "New wave", "new wave, nervy, upbeat, angular guitar, chorus bass, bright synths", "cool detached male vocal"),
    ],
  },
  {
    genre: "Electronic & Dance",
    presets: [
      p("electronic-synthwave", "Synthwave", "synthwave, nostalgic, driving mid-tempo, analog synths, gated drums, neon arpeggios", "airy male vocal"),
      p("electronic-deep-house", "Deep house", "deep house, smooth, late-night groove, warm bassline, soft chords, crisp hats", "sultry female vocal"),
      p("electronic-techno", "Techno", "techno, hypnotic, relentless, pounding kick, metallic percussion, acid line"),
      p("electronic-drum-and-bass", "Drum & bass", "drum and bass, fast, energetic, rolling breakbeats, deep sub bass, airy pads", "soaring female vocal"),
      p("electronic-trance", "Trance", "trance, euphoric, uplifting, supersaw leads, rolling bass, big breakdown", "ethereal female vocal"),
      p("electronic-dubstep", "Dubstep", "dubstep, heavy, half-time, wobbling bass, sharp snares, dark atmosphere"),
      p("electronic-electropop", "Electropop", "electropop, playful, bouncy, glitchy synths, punchy beat, chopped synth stabs", "quirky female vocal"),
    ],
  },
  {
    genre: "Hip-hop & R&B",
    presets: [
      p("hiphop-boom-bap", "Boom bap", "boom bap hip-hop, gritty, head-nodding, dusty drum breaks, jazzy piano sample", "confident male rap"),
      p("hiphop-trap", "Trap", "trap, dark, hard-hitting, rattling hi-hats, booming sub bass, eerie synth melody", "melodic male rap"),
      p("hiphop-conscious", "Conscious hip-hop", "conscious hip-hop, reflective, mid-tempo, soulful sample, live bass, warm keys", "thoughtful male rap"),
      p("hiphop-contemporary-rnb", "Contemporary R&B", "contemporary r&b, sensual, slow groove, lush keys, deep bass, crisp snaps", "silky female vocal"),
      p("hiphop-neo-soul", "Neo-soul", "neo-soul, warm, laid-back, electric piano, loose drums, round bass", "smoky female vocal"),
      p("hiphop-drill", "Drill", "drill, menacing, sliding sub bass, skittering hi-hats, dark piano"),
      p("hiphop-90s-rnb", "90s R&B", "90s r&b, smooth, romantic, swung drum machine, glossy keys, finger snaps", "smooth harmonised vocals"),
    ],
  },
  {
    genre: "Folk & Country",
    presets: [
      p("folk-acoustic", "Acoustic folk", "acoustic folk, intimate, gentle, fingerpicked guitar, soft harmonica", "warm male vocal"),
      p("folk-indie-folk", "Indie folk", "indie folk, tender, slow, acoustic guitar, soft piano, light strings", "soft female vocal"),
      p("folk-country", "Country", "country, heartfelt, mid-tempo, twangy electric guitar, pedal steel, fiddle", "warm twangy male vocal"),
      p("folk-bluegrass", "Bluegrass", "bluegrass, lively, fast, banjo rolls, fiddle, mandolin, upright bass", "high lonesome harmony vocals"),
      p("folk-americana", "Americana", "americana, dusty, mid-tempo, acoustic and electric guitars, organ, brushed drums", "weathered male vocal"),
      p("folk-celtic", "Celtic folk", "celtic folk, spirited, jig rhythm, tin whistle, fiddle, bodhran, bouzouki", "clear female vocal"),
      p("folk-sea-shanty", "Sea shanty", "sea shanty, rousing, stomping, accordion, foot stomps, hand drum, fiddle", "hearty group vocals"),
    ],
  },
  {
    genre: "Jazz & Blues",
    presets: [
      p("jazz-smooth", "Smooth jazz", "smooth jazz, relaxed, mellow groove, saxophone lead, electric piano, soft bass"),
      p("jazz-swing", "Swing", "swing jazz, joyful, upbeat, big band horns, walking bass, brushed drums", "crooning male vocal"),
      p("jazz-bebop", "Bebop", "bebop, fast, virtuosic, trumpet and saxophone, walking upright bass, ride cymbal"),
      p("jazz-vocal-ballad", "Jazz ballad", "jazz ballad, late-night, slow, soft piano trio, brushed snare, muted trumpet", "smoky female vocal"),
      p("jazz-bossa-nova", "Bossa nova", "bossa nova, breezy, gentle sway, nylon guitar, soft percussion, flute", "hushed female vocal"),
      p("jazz-delta-blues", "Delta blues", "delta blues, raw, slow, slide acoustic guitar, foot stomps, harmonica", "gravelly male vocal"),
      p("jazz-chicago-blues", "Electric blues", "electric blues, gritty, shuffle rhythm, stinging lead guitar, harmonica, piano", "powerful male vocal"),
    ],
  },
  {
    genre: "Soul & Funk",
    presets: [
      p("soul-classic", "Classic soul", "classic soul, warm, mid-tempo, horn section, tambourine, organ, tight drums", "powerful female vocal"),
      p("soul-funk", "Funk", "funk, groovy, tight, slap bass, chicken-scratch guitar, punchy horns", "gritty male vocal"),
      p("soul-disco", "Disco", "disco, joyful, four-on-the-floor, lush strings, octave bass, funky guitar", "soaring female vocal"),
      p("soul-gospel", "Gospel", "gospel, uplifting, rousing, tonewheel organ, piano, handclaps", "powerful lead and choir vocals"),
      p("soul-sixties", "Sixties soul", "sixties soul, sunny, upbeat, tambourine, bright horns, melodic bass", "sweet harmony vocals"),
      p("soul-boogie", "Boogie", "boogie, smooth, mid-tempo groove, synth bass, electric piano, clap snare", "smooth male vocal"),
    ],
  },
  {
    genre: "Metal & Punk",
    presets: [
      p("metal-heavy", "Heavy metal", "heavy metal, epic, galloping riffs, twin lead guitars, thundering drums", "high powerful male vocal"),
      p("metal-power", "Power metal", "power metal, triumphant, fast, soaring guitar leads, double kick, keyboards", "operatic male vocal"),
      p("metal-doom", "Doom metal", "doom metal, crushing, very slow, down-tuned riffs, heavy drums, bleak mood", "mournful male vocal"),
      p("metal-metalcore", "Metalcore", "metalcore, intense, breakdowns, chugging guitars, blast beats, melodic chorus", "screamed and sung vocals"),
      p("punk-classic", "Punk rock", "punk rock, rebellious, fast, three-chord distorted guitars, frantic drums", "shouted male vocal"),
      p("punk-pop-punk", "Pop punk", "pop punk, energetic, fast, bright power chords, catchy hooks, snappy drums", "youthful male vocal"),
      p("punk-post-punk", "Post-punk", "post-punk, cold, driving, prominent bass, angular guitar, mechanical drums", "deadpan baritone vocal"),
    ],
  },
  {
    genre: "Ambient & Cinematic",
    presets: [
      p("ambient-drone", "Ambient", "ambient, calm, slow, evolving warm pads, distant piano, soft textures"),
      p("ambient-space", "Space ambient", "space ambient, vast, weightless, shimmering synth drones, slow pulses"),
      p("cinematic-epic", "Epic orchestral", "epic orchestral, heroic, building, full orchestra, taiko drums, brass fanfares"),
      p("cinematic-score", "Film score", "film score, emotional, slow build, strings, felt piano, gentle french horn"),
      p("cinematic-neoclassical", "Neoclassical piano", "neoclassical, intimate, slow, solo felt piano, soft cello, room ambience"),
      p("cinematic-dark", "Dark cinematic", "dark cinematic, tense, brooding, low strings, pulsing synths, deep impacts"),
      p("cinematic-fantasy", "Fantasy adventure", "fantasy orchestral, whimsical, adventurous, harp, flutes, pizzicato strings, horns"),
    ],
  },
  {
    genre: "Latin & World",
    presets: [
      p("latin-reggaeton", "Reggaeton", "reggaeton, sultry, dembow rhythm, deep bass, bright synth plucks", "smooth male vocal"),
      p("latin-salsa", "Salsa", "salsa, fiery, upbeat, piano montuno, brass section, congas, timbales", "passionate male vocal"),
      p("latin-cumbia", "Cumbia", "cumbia, festive, swaying, accordion, guiro, hand percussion, round bass", "warm female vocal"),
      p("world-afrobeats", "Afrobeats", "afrobeats, sunny, danceable, syncopated percussion, highlife guitar, warm bass", "smooth male vocal"),
      p("world-reggae", "Reggae", "reggae, relaxed, one-drop rhythm, offbeat guitar skank, deep bass, organ bubble", "easygoing male vocal"),
      p("world-flamenco", "Flamenco", "flamenco, passionate, rhythmic, nylon guitar, palmas handclaps, cajon", "impassioned male vocal"),
      p("world-bollywood", "Bollywood", "bollywood film song, colourful, upbeat, tabla, dhol, strings, sitar", "bright female vocal"),
    ],
  },
  {
    genre: "Lo-fi & Chill",
    presets: [
      p("lofi-hip-hop", "Lo-fi hip-hop", "lo-fi hip-hop, cozy, slow, dusty drums, jazzy electric piano chords, vinyl crackle"),
      p("lofi-chillhop", "Chillhop", "chillhop, warm, relaxed groove, mellow guitar, soft keys, lazy swing drums"),
      p("lofi-chillwave", "Chillwave", "chillwave, hazy, nostalgic, washed-out synths, soft drum machine, tape warble", "dreamy male vocal"),
      p("lofi-downtempo", "Downtempo", "downtempo, smooth, slow groove, deep bass, atmospheric pads, soft breaks"),
      p("lofi-acoustic-chill", "Acoustic chill", "acoustic chill, mellow, easy, fingerpicked guitar, light shaker, soft bass", "soft female vocal"),
      p("lofi-jazzhop", "Jazzhop cafe", "jazzhop, late-night cafe, muted trumpet, upright bass, brushed beat, rain ambience"),
    ],
  },
];

const BY_ID: ReadonlyMap<string, StylePreset> = new Map(STYLE_GROUPS.flatMap((g) => g.presets.map((x) => [x.id, x] as const)));

export function presetById(id: string): StylePreset | undefined {
  return BY_ID.get(id);
}

/** The style string sent for a draft: the vocal part only for a song. */
export function styleFor(preset: StylePreset, kind: Kind): string {
  return kind === "song" && preset.vocal ? `${preset.tags}, ${preset.vocal}` : preset.tags;
}
