const NON_ENGLISH_LATIN_STOPWORDS = new Set([
  // German
  "nicht", "oder", "weil", "beim", "mit", "für", "über", "fehler", "und", "aber", "kann", "wird", "sind", "eine", "einen", "dieser", "diese", "durch", "nach", "auch", "wenn",
  // French
  "avec", "pour", "dans", "être", "erreur", "mais", "comme", "plus", "sont", "cette", "tous", "sans", "chez", "sous", "entre", "aussi", "très", "où", "déjà",
  // Spanish
  "pero", "para", "porque", "cuando", "donde", "también", "sobre", "desde", "hasta", "aunque", "entonces", "puede", "están",
]);

const FRANCO_ARAB_LEXICON = new Set([
  "msh", "mesh", "shghal", "shaghal", "3shan", "3ashan", "7aga", "keda", "kda", "el", "fel", "lazem", "momken", "3amel", "fe", "dy", "da", "leh", "3and", "bet3mel", "moshkela",
]);

const TECH_IDENT_ALLOWLIST =
  /^(?:utf\d+[a-z0-9]*|u?int\d+(?:array)?|f(?:16|32|64)|sha\d+(?:sum)?|md5|base\d+(?:url)?|win\d+[a-z]*|x(?:86|64)|arm\d+|p\d+|v\d+[a-z0-9.-]*|es20\d\d|http\d|h26[45]|k8s|i18n|l10n|a11y|e2e|sqlite\d+|fts\d+|r2|d1|s3|ec2|tls1[23]|oauth2|iso8601|rfc\d+|crc32|bge\d+|m3|3d|2d|64bit|32bit)$/i;

export function stripCodeAndLiterals(text: string): string {
  return String(text || "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`\n]+`/g, " ")
    .replace(/"[^"\n]{1,64}"/g, " ")
    .replace(/(?<![A-Za-z0-9])'[^'\n]{1,64}'(?![A-Za-z0-9])/g, " ");
}

export interface EnglishGateResult {
  ok: boolean;
  offending: Array<{ field: string; reason: string }>;
}

export function validateCanonicalEnglish(fields: Record<string, string | undefined>): EnglishGateResult {
  const offending: Array<{ field: string; reason: string }> = [];
  for (const [name, rawVal] of Object.entries(fields)) {
    const val = String(rawVal || "").trim();
    if (!val) continue;
    const prose = stripCodeAndLiterals(val);

    // 1. Non-Latin script check
    const allLetters = prose.match(/\p{L}/gu) || [];
    const nonLatin =
      prose.match(
        /[\p{Script=Arabic}\p{Script=Han}\p{Script=Cyrillic}\p{Script=Devanagari}\p{Script=Hebrew}\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}]/gu
      ) || [];
    const nonLatinWords =
      prose.match(/[\p{Script=Arabic}\p{Script=Han}\p{Script=Cyrillic}\p{Script=Devanagari}]+/gu) || [];
    if ((allLetters.length > 0 && nonLatin.length / allLetters.length > 0.05) || nonLatinWords.length >= 2) {
      offending.push({ field: name, reason: "non_latin_script" });
      continue;
    }

    // 2. Non-English Latin diacritics & stopwords (works even on short <6-word titles!)
    const words = prose.toLowerCase().match(/[a-z0-9äöüßéèêëàâçñáíóú']+|[a-z0-9]+/gi) || [];
    const cleanWords = words.map((w) => w.replace(/^'+|'+$/g, "")).filter(Boolean);
    let foreignHits = 0;
    let diacriticHits = 0;
    for (const w of cleanWords) {
      if (/[äöüßéèêëàâçñáíóú]/i.test(w)) diacriticHits++;
      if (NON_ENGLISH_LATIN_STOPWORDS.has(w)) foreignHits++;
    }
    if (
      foreignHits >= 2 ||
      diacriticHits >= 2 ||
      (diacriticHits >= 1 && foreignHits >= 1) ||
      (cleanWords.length >= 6 && foreignHits / cleanWords.length >= 0.15)
    ) {
      offending.push({ field: name, reason: "non_english_latin_prose" });
      continue;
    }

    // 3. Franco-Arab transliteration check
    let francoDigitWords = 0;
    let francoLexHits = 0;
    for (const w of cleanWords) {
      if (TECH_IDENT_ALLOWLIST.test(w)) continue;
      if (FRANCO_ARAB_LEXICON.has(w)) francoLexHits++;
      if (/^[a-z]*[2356789][a-z]+$/i.test(w) && !/^\d+(?:ms|kb|mb|gb|px|hz|fps|s|m|h|x)$/i.test(w)) {
        francoDigitWords++;
      }
    }
    if (francoDigitWords >= 2 || (francoDigitWords >= 1 && francoLexHits >= 1) || francoLexHits >= 3) {
      offending.push({ field: name, reason: "franco_arab_prose" });
      continue;
    }
  }
  return { ok: offending.length === 0, offending };
}
