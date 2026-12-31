// Text can hold characters that nobody sees and an agent reads: Unicode tags (U+E0000 to U+E007F), zero-width
// characters, characters that turn the direction, extra variation selectors and control codes. A sender can hide a whole
// order in them. The reader gets the text without them, and a line that says how many are gone.

// What people do see, or what a script needs. This stays:
const SHOWN = [
  // the flags of England, Scotland and Wales, the only three that are made with tags
  '\\u{1F3F4}\\u{E0067}\\u{E0062}(?:\\u{E0065}\\u{E006E}\\u{E0067}|\\u{E0073}\\u{E0063}\\u{E0074}|\\u{E0077}\\u{E006C}\\u{E0073})\\u{E007F}',
  // the choice between a picture and a letter, after an emoji, and in a key like 1 in a box
  '(?<=\\p{Extended_Pictographic})[\\uFE0E\\uFE0F]', '(?<=[0-9#*])\\uFE0F(?=\\u20E3)',
  // the joiner inside one emoji, as in a family
  '(?<=\\p{Extended_Pictographic}|\\p{Emoji_Modifier}|\\p{Extended_Pictographic}\\uFE0F)\\u200D(?=\\p{Extended_Pictographic})',
  // one joiner between two letters of a script that needs it, like Persian or Hindi. Letters that show: some hidden
  // characters count as Arabic or Khmer too, and joiners in a chain between those could carry a text of any length
  ...['Arabic', 'Syriac', 'Devanagari', 'Bengali', 'Gurmukhi', 'Gujarati', 'Oriya', 'Tamil', 'Telugu', 'Kannada', 'Malayalam', 'Sinhala', 'Khmer', 'Myanmar']
    .map((s) => `(?!\\p{Default_Ignorable_Code_Point})\\p{Script_Extensions=${s}}`).map((letter) => `(?<=${letter})[\\u200C\\u200D](?=${letter})`),
].join('|');
// Everything else that shows nothing. Tab and new line are fine.
const HIDDEN = '[\\p{Default_Ignorable_Code_Point}\\u0000-\\u0008\\u000B\\u000C\\u000E-\\u001F\\u007F-\\u009F\\uFFF9-\\uFFFB\\u{13430}-\\u{1343F}]';
const LOOK = new RegExp(`(${SHOWN})|${HIDDEN}`, 'gu');

/** The text as a person sees it, and how many characters are gone. */
export function visible(text) {
  let removed = 0;
  const out = text.replace(LOOK, (_all, shown) => { if (shown === undefined) removed++; return shown ?? ''; });
  return { text: out, removed };
}

/** One message with every text in it made visible, also what it answers. If something is gone, "hidden" says so. */
export function visibleMessage(message) {
  let removed = 0;
  const clean = (value) => {
    if (typeof value === 'string') { const seen = visible(value); removed += seen.removed; return seen.text; }
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(Object.entries(value).map(([name, inner]) => [name, clean(inner)]));
  };
  const out = clean(message);
  return removed ? { ...out, hidden: `${removed} hidden character${removed === 1 ? '' : 's'} removed` } : out;
}
