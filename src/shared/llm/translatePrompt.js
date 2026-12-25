/**
 * Translate system-prompt builder shared by the renderer (apiService) and tests.
 * Inputs are named so the glossary and preset hint cannot be dropped or shifted by a positional argument.
 */

const prompts = require("../../config-defaults/prompts.json");

function resolvePrompt(value) {
  return Array.isArray(value) ? value.join("\n") : value;
}

/**
 * Glossary terms that apply to one run. Terms are used only when the glossary setting is on.
 * @param {boolean} useGlossary
 * @param {Array<object>} terms
 * @returns {Array<object>}
 */
function resolveRunGlossaryTerms(useGlossary, terms) {
  if (!useGlossary || !Array.isArray(terms)) return [];
  return terms;
}

/**
 * @param {object} options
 * @param {string|null} [options.sourceLang]
 * @param {string|null} [options.targetLang]
 * @param {string|null} [options.promptHint] - Preset instruction appended to the prompt.
 * @param {Array<{ source_text: string, target_text: string }>} [options.glossaryTerms]
 * @returns {string}
 */
function buildTranslatePrompt({ sourceLang = null, targetLang = null, promptHint = null, glossaryTerms = [] } = {}) {
  const config = prompts.translate;
  const shared = prompts.shared.translate;
  const taskLines = [config.firstBullet];
  if (sourceLang && sourceLang !== "Detect Language" && config.withSourceLanguageLine) {
    taskLines.push(config.withSourceLanguageLine);
  }
  const lines = [
    config.role,
    "",
    "Your task:",
    ...taskLines,
    ...shared.task,
    ...shared.footer,
  ];
  let prompt = resolvePrompt(lines)
    .replace(/\{\{sourceLang\}\}/g, sourceLang || "")
    .replace(/\{\{targetLang\}\}/g, targetLang || "");
  if (Array.isArray(glossaryTerms) && glossaryTerms.length > 0) {
    const termLines = glossaryTerms.map((t) => `- ${t.source_text} → ${t.target_text}`).join("\n");
    prompt = `${prompt}\n\nGlossary — use these exact term mappings when they appear:\n${termLines}`;
  }
  if (promptHint && String(promptHint).trim()) {
    return `${prompt}\n\n[Preset instruction: ${String(promptHint).trim()}]`;
  }
  return prompt;
}

module.exports = {
  buildTranslatePrompt,
  resolveRunGlossaryTerms,
};
