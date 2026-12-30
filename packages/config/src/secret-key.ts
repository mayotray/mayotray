const secretToken = /(?:^|[._-])(?:password|secret|token|api[_-]?key|private[_-]?key|access[_-]?key)(?:$|[._-])/i;

export function isSecretKey(key: string): boolean {
  return secretToken.test(key);
}
