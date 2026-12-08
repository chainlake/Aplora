export function identifier(value: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) throw new Error('Invalid ClickHouse identifier.');
  return `\`${value}\``;
}
