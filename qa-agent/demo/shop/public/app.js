import { CATALOG, addItem, applyDiscount, totals } from '/src/cart.js';

const cart = [];
let rate = 0;
const money = (n) => '$' + n.toFixed(2);
const $ = (id) => document.getElementById(id);

function render() {
  $('cart').replaceChildren(...cart.map((l) => {
    const li = document.createElement('li');
    const p = CATALOG.find((x) => x.id === l.id);
    li.textContent = `${p.name} × ${l.qty}`;
    li.dataset.testid = 'cart-line';
    li.setAttribute('data-testid', 'cart-line');
    return li;
  }));
  const t = totals(cart, rate);
  $('cart').closest('section').querySelector('[data-testid=subtotal]').textContent = money(t.sub);
  document.querySelector('[data-testid=discount]').textContent = money(t.discount);
  document.querySelector('[data-testid=shipping]').textContent = money(t.shipping);
  document.querySelector('[data-testid=total]').textContent = money(t.total);
}

$('products').replaceChildren(...CATALOG.map((p) => {
  const li = document.createElement('li');
  const b = document.createElement('button');
  b.textContent = `Add ${p.name}`;
  b.onclick = () => { addItem(cart, p.id); render(); };
  li.append(`${p.name} — ${money(p.price)} `, b);
  return li;
}));

$('apply').onclick = () => {
  const r = applyDiscount($('code').value);
  rate = r.rate;
  $('code-error').textContent = r.error ?? '';
  render();
};

render();
