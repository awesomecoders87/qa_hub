// Cart pricing logic (runs in the browser).
export const CATALOG = [
  { id: 'mug', name: 'Coffee Mug', price: 12 },
  { id: 'tee', name: 'T-Shirt', price: 25 },
  { id: 'cap', name: 'Cap', price: 18 },
];

export function addItem(cart, id) {
  const line = cart.find((l) => l.id === id);
  if (line) line.qty += 1;
  else cart.push({ id, qty: 1 });
  return cart;
}

export function subtotal(cart) {
  return cart.reduce((sum, l) => sum + CATALOG.find((p) => p.id === l.id).price * l.qty, 0);
}

export function applyDiscount(code) {
  if (code === 'SAVE10') return { rate: 0.1, error: null };
  return { rate: 0, error: 'Invalid discount code' };
}

export function totals(cart, discountRate) {
  const sub = subtotal(cart);
  const discount = Math.round(sub * discountRate * 100) / 100;
  const afterDiscount = sub - discount;
  const shipping = cart.length === 0 ? 0 : afterDiscount > 50 ? 0 : 5;
  return { sub, discount, shipping, total: afterDiscount + shipping };
}
