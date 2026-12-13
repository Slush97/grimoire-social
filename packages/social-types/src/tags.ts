// Curated predefined tags for Grimoire Social profiles.
// Split across vibe/aesthetic and purpose/utility so modpacks differentiate
// cleanly instead of collapsing into generic asset-type buckets like "skins".

export const PROFILE_TAGS = [
  'vanilla-plus',
  'lore-friendly',
  'anime',
  'meme',
  'seasonal',
  'overhaul',
  'competitive',
  'fps',
  'qol',
  'hud',
  'audio',
  'vfx',
] as const;

export type ProfileTag = (typeof PROFILE_TAGS)[number];

export const MAX_PROFILE_TAGS = 4;

export interface ModTagHint {
  hint?: {
    name?: string;
    category?: string;
    fileLabel?: string;
  };
}

const TAG_PATTERNS: ReadonlyArray<{ tag: ProfileTag; pattern: RegExp }> = [
  { tag: 'vanilla-plus', pattern: /\b(?:vanilla\+|vanilla plus|vanilla|faithful|stock\+)\b/i },
  { tag: 'lore-friendly', pattern: /\b(?:lore[- ]?friendly|immersive|canon|art[- ]?deco|noir)\b/i },
  { tag: 'anime', pattern: /\b(?:anime|umamusume|uma[- ]?lock|uma\b|hololive|vtuber|waifu|touhou|persona|genshin|miku|fate|jujutsu|chainsaw)\b/i },
  { tag: 'meme', pattern: /\b(?:meme|shitpost|funny|goofy|gooner|cursed|feet|brainrot|troll|silly|bunn(?:y|ies)|puppy)\b/i },
  { tag: 'seasonal', pattern: /\b(?:christmas|xmas|jolly|winter|halloween|spooky|holiday|summer|easter|valentine|festive)\b/i },
  { tag: 'overhaul', pattern: /\b(?:overhaul|all heroes|every character|full pack|complete pack|conversion|pack\s+\d)\b/i },
  { tag: 'competitive', pattern: /\b(?:comp|competitive|tryhard|ranked|clarity|minimal|clean|esports|crosshair|reticle|visibility)\b/i },
  { tag: 'fps', pattern: /\b(?:fps|perf|performance|low[- ]?poly|no[- ]?fog|potato|config|optimization|boost)\b/i },
  { tag: 'qol', pattern: /\b(?:qol|quality of life|qollock|utility|fix|fixes|improved|better|helper|auto[- ]?leveler)\b/i },
  { tag: 'hud', pattern: /\b(?:hud|minimap|scoreboard|health[- ]?bar|top[- ]?bar|ui|menu|shop|overlay|hitmarker)\b/i },
  { tag: 'audio', pattern: /\b(?:sound|sounds|audio|music|voice|announcer|sfx|killstreak|voiceline|voiceover)\b/i },
  { tag: 'vfx', pattern: /\b(?:vfx|particle|particles|effect|effects|ability|recolor|tracer|glow|shader)\b/i },
];

/** Best-effort tag suggestions derived from a portable profile's mod hints
 *  and optional profile title. Used to pre-suggest chips in PublishDialog;
 *  the user always has final say. */
export function suggestTagsFromMods(
  mods: readonly ModTagHint[],
  title?: string,
  maxSuggestions = 3
): ProfileTag[] {
  const scores = new Map<ProfileTag, number>();
  const bump = (text: string, weight: number) => {
    if (!text) return;
    for (const { tag, pattern } of TAG_PATTERNS) {
      if (pattern.test(text)) {
        scores.set(tag, (scores.get(tag) ?? 0) + weight);
      }
    }
  };

  if (title) bump(title, 3);
  for (const mod of mods) {
    const hint = mod.hint;
    if (!hint) continue;
    if (hint.category) bump(hint.category, 2);
    if (hint.name) bump(hint.name, 1);
  }
  if (mods.length >= 30) {
    scores.set('overhaul', (scores.get('overhaul') ?? 0) + 2);
  }

  return Array.from(scores.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, Math.min(maxSuggestions, MAX_PROFILE_TAGS))
    .map(([tag]) => tag);
}
