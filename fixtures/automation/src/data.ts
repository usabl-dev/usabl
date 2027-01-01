export interface Part {
  id: string;
  name: string;
  stock: number;
}

export const parts: Part[] = [
  { id: 'P-100', name: 'Hinge, steel', stock: 42 },
  { id: 'P-101', name: 'Bracket, left', stock: 8 },
  { id: 'P-102', name: 'Bracket, right', stock: 11 },
];

export const orders = [
  { id: 'O-31', part: 'Hinge, steel', quantity: 20, state: 'Shipped' },
  { id: 'O-32', part: 'Bracket, left', quantity: 5, state: 'Open' },
];
