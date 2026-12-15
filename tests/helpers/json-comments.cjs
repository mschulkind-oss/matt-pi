// Test-side reader for JSON with comments, matching the pack manifests used here.
function parseJsonWithComments(text) {
  const withoutComments = text.replace(/("(?:\\[\s\S]|[^"\\])*")|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g,
    (match, string) => string ?? match.replace(/[^\r\n]/g, " "));
  return JSON.parse(withoutComments);
}

module.exports = { parseJsonWithComments };
