# Orders API

## GET /orders/:id

| Case | Status | Body |
|---|---|---|
| Order exists | 200 | the order: `{ id, field, product, liters }` |
| No order with that id | 404 | `{ error: "order_not_found" }` |
| id is not a positive integer | 400 | `{ error: "invalid_id" }` |
