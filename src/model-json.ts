/**
 * Parse a model answer without extracting JSON from surrounding prose.
 * The entire trimmed answer must be JSON or one complete Markdown JSON fence.
 */
export function parseModelJson(text: string): unknown {
  if (typeof text !== 'string') throw new TypeError('Model JSON must be text.');
  const trimmed = text.trim();
  if (trimmed === '') throw new Error('Model returned an empty answer instead of JSON.');
  const fenced = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i.exec(trimmed);
  const json = trimmed.startsWith('```') ? fenced?.[1] : trimmed;
  if (json === undefined) {
    throw new Error('Model answer must be plain JSON or exactly one complete JSON Markdown fence.');
  }
  try {
    return JSON.parse(json) as unknown;
  } catch (error) {
    throw new Error('Model answer does not contain valid JSON.', { cause: error });
  }
}
