import type { GlossaryTerm } from "../utils/misc/glossaryUtils";

/** Glossary fields the translate prompt reads. */
export type TranslateGlossaryTerm = Pick<GlossaryTerm, "source_text" | "target_text">;

/**
 * One translate run. `glossaryTerms` must already be filtered for the run (see
 * `resolveRunGlossaryTerms`). `promptHint` is filled from the active preset by the caller.
 */
export interface TranslateRequest {
  text: string;
  targetLang: string;
  model: string;
  sourceLang?: string | null;
  signal?: AbortSignal | null;
  glossaryTerms?: TranslateGlossaryTerm[];
  promptHint?: string | null;
}

/** One rewrite run. `promptHint` is filled from the active preset by the caller. */
export interface RewriteRequest {
  text: string;
  mode: string;
  model: string;
  sourceLang?: string | null;
  signal?: AbortSignal | null;
  promptHint?: string | null;
}

/** Transform prompt fields as stored in the transform prompt catalogue. */
export interface TransformPromptConfig {
  name: string;
  role?: string;
  instructions?: string | string[];
  output_description?: string;
  temperature?: number;
  target_language?: unknown;
}

/** One transform run. `promptHint` is filled from the active preset by the caller. */
export interface TransformRequest {
  text: string;
  promptConfig: TransformPromptConfig;
  model: string;
  signal?: AbortSignal | null;
  statedFromLang?: string | null;
  promptHint?: string | null;
}
