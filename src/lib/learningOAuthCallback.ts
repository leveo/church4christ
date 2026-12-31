/**
 * Reads the answer of an authorization server from the return address. Exactly one code and one
 * state are needed. Every other name is ignored: Google adds scope, authuser and prompt, and
 * RFC 6749 section 4.1.2 says a client must ignore response parameters it does not recognize.
 */
export function readLearningOAuthAnswer(
  url: URL,
  maximumCodeLength: number,
): { readonly code: string; readonly state: string } {
  const codes = url.searchParams.getAll('code');
  const states = url.searchParams.getAll('state');
  const [code] = codes;
  const [state] = states;
  if (
    codes.length !== 1 || code.length < 1 || code.length > maximumCodeLength || !/^[\x21-\x7e]+$/u.test(code)
    || states.length !== 1 || !/^[A-Za-z0-9_-]{43,128}$/u.test(state)
  ) throw new Error('query');
  return { code, state };
}
