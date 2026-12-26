const resetting = new WeakSet<TokenDocument>();

export function isMovementReset(token: TokenDocument): boolean {
  return resetting.has(token);
}

export function beginMovementReset(token: TokenDocument): void {
  resetting.add(token);
}

export function endMovementReset(token: TokenDocument): void {
  resetting.delete(token);
}
