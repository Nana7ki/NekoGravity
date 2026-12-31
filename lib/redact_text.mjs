const mask = '[REDACTED]';
const fields = /(?<![\w-])[\w-]{0,96}(?:api[-_ ]?key|csrf(?:[-_]?token)?|auth(?:orization)?|password|passwd|cookie|secret|token|username|user_name|private_key)["']?\s*[:=]\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|(?:(?:bearer|basic)\s+)?[^\s,;}\]]+)/gi;
const secrets = /\b(?:bearer|basic)\s+[^\s,;"']+|\b(?:sk[-_]|gh[pousr]_|github_pat_|A[KS]IA|AIza|xox[baprs]-|glpat-|ya29\.)[\w.-]{8,}|\bey[JA][\w-]*\.[\w-]+\.[\w-]+|https?:\/\/[^/\s@]+:[^/\s@]+@/gi;

export function redact(s) {
  if (typeof s !== 'string') throw new TypeError('需要文字。');
  return s.replace(/-----BEGIN [\w -]+-----[\s\S]*?(?:-----END [\w -]+-----|$)/g, mask)
    .replace(/\b(?:set-cookie|cookie)\s*:\s*[^\r\n]*/gi, mask)
    .replace(fields, mask).replace(secrets, mask)
    .replace(/((?:[a-z]:)?[\\/]+(?:users|home|documents and settings)[\\/]+)[^/\\\r\n"<>]+/gi,'$1<USER>')
    .replace(/(?:[a-z]:[\\/](?![\\/]*users[\\/])|\\\\[^\\\s]+\\|(?<!\S)\/(?:root|etc|var|mnt|opt|private)\/)[^\r\n"<>]*/gi,'[PATH]')
    .replace(/(?:^|[\\/])(?:\.ssh|\.aws|\.gnupg|\.gemini|\.env\S*|credentials?|id_rsa|cookies|login data)[^\r\n"]*/gi,'[PRIVATE]');
}
