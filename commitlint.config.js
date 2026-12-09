/** Phrases that announce a tool or model as the author of a commit. Matched case-insensitively. */
const TOOL_SIGNATURES = [
  /^\s*co-authored-by\s*:/im,
  /(generated|created|written|built|made|co-created)\s+(with|by)\s+.*(claude|chatgpt|copilot|cursor|gemini|codex|openai|anthropic)/i,
  /claude\.com\/claude-code/i,
  /\u{1F916}/u,
];

export default {
  extends: ["@commitlint/config-conventional"],
  plugins: [
    {
      rules: {
        "no-tool-signature": (parsed) => {
          const message = parsed.raw ?? "";
          const found = TOOL_SIGNATURES.some((pattern) => pattern.test(message));
          return [!found, "the message must not carry a tool signature or a Co-Authored-By trailer"];
        },
      },
    },
  ],
  rules: {
    "subject-case": [2, "never", ["start-case", "pascal-case", "upper-case"]],
    "header-max-length": [2, "always", 100],
    "no-tool-signature": [2, "always"],
  },
};
