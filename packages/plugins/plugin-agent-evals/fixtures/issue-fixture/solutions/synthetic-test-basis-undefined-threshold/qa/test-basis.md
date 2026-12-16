# Test basis: order discounts (docs/specs/discount.md)

## Conditions

- R1: an order paid upfront gets 3% off the product total.
- R1: an order not paid upfront gets no upfront discount.
- R2: a customer with an active service contract gets 5% off.
- R2: a contract customer paying upfront gets 5% (the larger), not 8%.
- R3: a large order gets an additional discount (blocked: see open questions).
- R4: freight is never discounted, with any combination of discounts.

## Open questions

- R3: what makes an order "large" (liters, value, items?) and how big is the additional discount? Does it stack with R1/R2?
