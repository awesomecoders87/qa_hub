# Feature: Shopping cart

Customers add products to a cart, can apply one discount code, and see a price breakdown.

## Rules

- **CART-1** Clicking "Add <product>" adds the product to the cart with quantity 1. Adding the same product again increases its quantity by 1 (no duplicate lines).
- **CART-2** Subtotal is the sum of price × quantity for every line.
- **CART-3** The code `SAVE10` gives 10% off the subtotal. Codes are **case-insensitive** and surrounding spaces are ignored (`save10`, ` Save10 ` are valid).
- **CART-4** Any other code shows the error "Invalid discount code" and applies no discount. The discount field's button is labelled "Apply".
- **CART-5** Shipping is free when the subtotal after discount is **$50.00 or more**; otherwise shipping is $5.00. An empty cart has no shipping.
- **CART-6** Total = subtotal − discount + shipping. All amounts are shown as dollars with two decimals, e.g. `$45.00`.
