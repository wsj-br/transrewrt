const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { buildTranslatePrompt, resolveRunGlossaryTerms } = require("./translatePrompt");

const GLOSSARY_HEADER = "Glossary — use these exact term mappings when they appear:";

const enTerms = [
  { source_language: "English", target_language: "Spanish", source_text: "invoice", target_text: "factura" },
  { source_language: "English", target_language: "Spanish", source_text: "due date", target_text: "fecha de vencimiento" },
];

describe("buildTranslatePrompt glossary", () => {
  it("adds one mapping line per glossary term", () => {
    const prompt = buildTranslatePrompt({ sourceLang: "English", targetLang: "Spanish", glossaryTerms: enTerms });
    assert.ok(prompt.includes(GLOSSARY_HEADER));
    assert.ok(prompt.includes("- invoice → factura"));
    assert.ok(prompt.includes("- due date → fecha de vencimiento"));
  });

  it("omits the glossary section when no terms are passed", () => {
    const prompt = buildTranslatePrompt({ sourceLang: "English", targetLang: "Spanish" });
    assert.equal(prompt.includes(GLOSSARY_HEADER), false);
    assert.equal(prompt.includes("→"), false);
  });

  it("omits the glossary section for an empty term list", () => {
    const prompt = buildTranslatePrompt({ sourceLang: "English", targetLang: "Spanish", glossaryTerms: [] });
    assert.equal(prompt.includes(GLOSSARY_HEADER), false);
  });

  it("places the glossary before the preset instruction", () => {
    const prompt = buildTranslatePrompt({
      sourceLang: "English",
      targetLang: "Spanish",
      promptHint: "Keep a formal tone.",
      glossaryTerms: enTerms,
    });
    const glossaryAt = prompt.indexOf(GLOSSARY_HEADER);
    const hintAt = prompt.indexOf("[Preset instruction: Keep a formal tone.]");
    assert.ok(glossaryAt > 0);
    assert.ok(hintAt > glossaryAt);
    assert.ok(prompt.endsWith("[Preset instruction: Keep a formal tone.]"));
  });

  it("keeps the preset instruction when there is no glossary", () => {
    const prompt = buildTranslatePrompt({ sourceLang: "English", targetLang: "Spanish", promptHint: "Be brief." });
    assert.ok(prompt.endsWith("[Preset instruction: Be brief.]"));
    assert.equal(prompt.includes(GLOSSARY_HEADER), false);
  });
});

describe("resolveRunGlossaryTerms", () => {
  it("returns the loaded terms when the glossary is enabled", () => {
    assert.deepEqual(resolveRunGlossaryTerms(true, enTerms), enTerms);
  });

  it("returns no terms when the glossary is disabled, even if terms are loaded", () => {
    assert.deepEqual(resolveRunGlossaryTerms(false, enTerms), []);
    assert.deepEqual(resolveRunGlossaryTerms(undefined, enTerms), []);
  });

  it("returns no terms when the loaded value is not a list", () => {
    assert.deepEqual(resolveRunGlossaryTerms(true, null), []);
    assert.deepEqual(resolveRunGlossaryTerms(true, undefined), []);
  });
});

describe("glossary reaches the translate prompt end to end", () => {
  it("includes selected language-pair terms when the glossary is enabled", () => {
    const prompt = buildTranslatePrompt({
      sourceLang: "English",
      targetLang: "Spanish",
      glossaryTerms: resolveRunGlossaryTerms(true, enTerms),
    });
    assert.ok(prompt.includes("- invoice → factura"));
  });

  it("leaves glossary terms out when the glossary is disabled", () => {
    const prompt = buildTranslatePrompt({
      sourceLang: "English",
      targetLang: "Spanish",
      glossaryTerms: resolveRunGlossaryTerms(false, enTerms),
    });
    assert.equal(prompt.includes(GLOSSARY_HEADER), false);
    assert.equal(prompt.includes("invoice"), false);
  });

  it("uses the same glossary on a fallback attempt built from the same request", () => {
    const request = {
      sourceLang: "English",
      targetLang: "Spanish",
      glossaryTerms: resolveRunGlossaryTerms(true, enTerms),
    };
    const primary = buildTranslatePrompt(request);
    const fallback = buildTranslatePrompt({ ...request });
    assert.equal(fallback, primary);
    assert.ok(fallback.includes("- due date → fecha de vencimiento"));
  });
});
