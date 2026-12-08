// An offline stand-in for "which skill would an agent load for this request". It sees only what an agent sees before
// loading a skill, the name and the description, and scores them with TF-IDF cosine over English words (lightly
// stemmed) and Chinese character bigrams. It is a lexical heuristic: it does not prove that a model routes the same
// way, but a description that this cannot tell apart from its neighbours is very likely ambiguous to a model too.
import { examplePhrases, positivePart } from "./skills.mjs";

const STOPWORDS = new Set(
  (
    "a an the and or but if of to in on at by for from with as is are was were be been being it its this that these " +
    "those i me my we our you your he she they them their what which who whom when where why how do does did done " +
    "can could should would will shall may might must not no yes so than then there here into onto out up down over " +
    "about after before again all any both each few more most other some such only own same too very just also let " +
    "please make get use like say says said want need one two s t ll ve re d m"
  ).split(" "),
);

/** A light stemmer: enough to meet plural, -ing and -ed forms of the same word. */
export function stem(word) {
  if (word.length > 5 && word.endsWith("ies")) return `${word.slice(0, -3)}y`;
  if (word.length > 5 && word.endsWith("ing")) return word.slice(0, -3);
  if (word.length > 4 && word.endsWith("ed")) return word.slice(0, -2);
  if (word.length > 4 && word.endsWith("es") && /(ch|sh|x|ss)es$/.test(word)) return word.slice(0, -2);
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
}

const CJK = /[㐀-鿿]/;

/** Chinese function characters. A bigram made only of these (这个, 一下, 怎么, 我们, 以后) carries no topic. */
const ZH_FUNCTION = new Set([..."的了是在我你他她它们这那个把给一下么怎什吗呢吧就都也和与及让被要会能可以之前后再还很有没不对用帮请先"]);

/** Tokens of a text: stemmed English words without stopwords, `mira.*` tool names whole, Chinese character bigrams. */
export function tokenize(text) {
  const tokens = [];
  const lower = text.toLowerCase();
  for (const match of lower.matchAll(/mira\.[a-z.]+|[a-z][a-z0-9]*|[㐀-鿿]+/g)) {
    const token = match[0];
    if (token.startsWith("mira.")) {
      tokens.push(token.replace(/\.$/, ""));
    } else if (CJK.test(token)) {
      if (token.length === 1) tokens.push(token);
      for (let index = 0; index + 1 < token.length; index += 1) {
        const bigram = token.slice(index, index + 2);
        if (!(ZH_FUNCTION.has(bigram[0]) && ZH_FUNCTION.has(bigram[1]))) tokens.push(bigram);
      }
    } else if (!STOPWORDS.has(token)) {
      tokens.push(stem(token));
    }
  }
  return tokens;
}

function counts(tokens, weight = 1, into = new Map()) {
  for (const token of tokens) into.set(token, (into.get(token) ?? 0) + weight);
  return into;
}

/** What a skill offers for matching: its name words and the "use when" part of its description, examples twice. */
function skillTerms(skill) {
  const nameWords = skill.name.split("-").filter((word) => word !== "mirabase");
  const positive = positivePart(skill.description);
  const terms = counts(tokenize(positive));
  counts(tokenize(examplePhrases(positive).join(" ")), 1, terms);
  counts(tokenize(nameWords.join(" ")), 2, terms);
  return terms;
}

function norm(vector) {
  let sum = 0;
  for (const value of vector.values()) sum += value * value;
  return Math.sqrt(sum);
}

function cosine(left, right) {
  let dot = 0;
  for (const [token, value] of left) dot += value * (right.get(token) ?? 0);
  const denominator = norm(left) * norm(right);
  return denominator === 0 ? 0 : dot / denominator;
}

/**
 * `noneBelow`: a request whose best score is lower loads no skill. `minShared`: nor does one that shares fewer distinct
 * terms with its best skill (one common word is not a topic), unless its score reaches `clearScore`.
 */
export function buildRouter(skills, { noneBelow = 0.08, minShared = 2, clearScore = 0.15 } = {}) {
  const terms = skills.map(skillTerms);
  const df = new Map();
  for (const skillTermCounts of terms) for (const token of skillTermCounts.keys()) df.set(token, (df.get(token) ?? 0) + 1);
  const idf = (token) => Math.log(1 + skills.length / (df.get(token) ?? skills.length));
  const weigh = (termCounts) => {
    const vector = new Map();
    for (const [token, count] of termCounts) if (df.has(token)) vector.set(token, (1 + Math.log(count)) * idf(token));
    return vector;
  };
  const vectors = terms.map(weigh);

  /** Skills ranked for a request, best first, with the score of each. */
  function rank(prompt) {
    const query = weigh(counts(tokenize(prompt)));
    return skills
      .map((skill, index) => ({
        skill: skill.name,
        score: cosine(query, vectors[index]),
        shared: [...query.keys()].filter((token) => vectors[index].has(token)).length,
      }))
      .sort((left, right) => right.score - left.score);
  }

  /** The skill to load, or null when nothing scores above the floor. */
  function route(prompt) {
    const ranked = rank(prompt);
    const best = ranked[0];
    if (best.score < noneBelow) return null;
    return best.shared >= minShared || best.score >= clearScore ? best.skill : null;
  }

  /** Cosine between two skills' description vectors. */
  function similarity(left, right) {
    return cosine(vectors[skills.findIndex((skill) => skill.name === left)], vectors[skills.findIndex((skill) => skill.name === right)]);
  }

  return { rank, route, similarity };
}

/** Accuracy, misses and the narrowest margins of a trigger set. */
export function evaluateTriggers(router, prompts) {
  const results = prompts.map((item) => {
    const ranked = router.rank(item.prompt);
    const chosen = router.route(item.prompt);
    const top2 = ranked.slice(0, 2).map((entry) => entry.skill);
    return {
      ...item,
      chosen,
      ok: chosen === item.expect,
      inTop2: item.expect === null ? chosen === null : top2.includes(item.expect),
      margin: ranked[0].score - ranked[1].score,
      ranked: ranked.slice(0, 3),
    };
  });
  const positive = results.filter((result) => result.expect !== null);
  const negative = results.filter((result) => result.expect === null);
  const share = (list, key) => (list.length === 0 ? 1 : list.filter((result) => result[key]).length / list.length);
  return {
    total: results.length,
    top1: share(positive, "ok"),
    top2: share(positive, "inTop2"),
    noneCorrect: share(negative, "ok"),
    byLanguage: Object.fromEntries(["en", "zh"].map((lang) => [lang, share(positive.filter((result) => result.lang === lang), "ok")])),
    misses: results.filter((result) => !result.ok),
    narrow: positive.filter((result) => result.ok).sort((left, right) => left.margin - right.margin).slice(0, 5),
  };
}

/** Pairwise description similarity, highest first, and example phrases that two skills share. */
export function overlapReport(router, skills) {
  const pairs = [];
  for (let left = 0; left < skills.length; left += 1) {
    for (let right = left + 1; right < skills.length; right += 1) {
      pairs.push({ pair: [skills[left].name, skills[right].name], similarity: router.similarity(skills[left].name, skills[right].name) });
    }
  }
  pairs.sort((first, second) => second.similarity - first.similarity);
  const owners = new Map();
  for (const skill of skills) {
    for (const phrase of examplePhrases(skill.description)) {
      const key = phrase.toLowerCase();
      owners.set(key, [...(owners.get(key) ?? []), skill.name]);
    }
  }
  const sharedPhrases = [...owners].filter(([, names]) => names.length > 1).map(([phrase, names]) => ({ phrase, skills: names }));
  return { pairs, sharedPhrases };
}
