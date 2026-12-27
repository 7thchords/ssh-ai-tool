export function machineLabel(name: string, address: string): string {
  if (!name || name === address) return address;
  return address ? name + '（' + address + '）' : name;
}
