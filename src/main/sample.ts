/** A small shop to try the app with. Every value is made up, and the same each time. */
export const SAMPLE = `
CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE, city TEXT NOT NULL, joined DATE NOT NULL);
CREATE TABLE products (id INTEGER PRIMARY KEY, name TEXT NOT NULL, category TEXT NOT NULL, price DECIMAL(10,2) NOT NULL, details JSON);
CREATE TABLE orders (id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL REFERENCES customers(id), status TEXT NOT NULL, placed_at DATETIME NOT NULL);
CREATE TABLE order_items (id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES orders(id), product_id INTEGER NOT NULL REFERENCES products(id), quantity INTEGER NOT NULL, price DECIMAL(10,2) NOT NULL);
CREATE INDEX orders_customer ON orders(customer_id);
CREATE INDEX items_order ON order_items(order_id);
INSERT INTO products (name, category, price, details) VALUES
  ('Desk lamp', 'Home', 34.5, '{"colour":"black","watts":9}'), ('Oak shelf', 'Home', 89, '{"width_cm":80}'), ('Wool blanket', 'Home', 62, '{"colour":"grey"}'), ('Coffee grinder', 'Kitchen', 48, '{"burrs":"steel"}'),
  ('Chef knife', 'Kitchen', 75.25, '{"length_cm":20}'), ('Tea pot', 'Kitchen', 29.9, NULL), ('Trail shoes', 'Outdoor', 119, '{"sizes":[38,40,42,44]}'), ('Rain jacket', 'Outdoor', 139.5, '{"colour":"green"}'),
  ('Water bottle', 'Outdoor', 18, NULL), ('Notebook', 'Office', 7.5, '{"pages":192}'), ('Gel pens', 'Office', 11.2, '{"count":6}'), ('Laptop stand', 'Office', 54, '{"folds":true}');
WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 120),
  f(k, v) AS (VALUES (0,'Asha'),(1,'Ben'),(2,'Carla'),(3,'Daniel'),(4,'Emeka'),(5,'Fatima'),(6,'Goran'),(7,'Hana'),(8,'Ines'),(9,'Jonas'),(10,'Kavya'),(11,'Liam')),
  l(k, v) AS (VALUES (0,'Rao'),(1,'Okafor'),(2,'Silva'),(3,'Novak'),(4,'Tanaka'),(5,'Meyer'),(6,'Haddad'),(7,'Larsen'),(8,'Iyer'),(9,'Costa')),
  c(k, v) AS (VALUES (0,'Pune'),(1,'Lagos'),(2,'Lisbon'),(3,'Osaka'),(4,'Berlin'),(5,'Toronto'))
INSERT INTO customers SELECT i, f.v || ' ' || l.v, lower(f.v) || '.' || lower(l.v) || i || '@example.com', c.v, date('2025-01-01', '+' || (i * 5 % 400) || ' days')
  FROM n JOIN f ON f.k = i % 12 JOIN l ON l.k = i * 7 / 12 % 10 JOIN c ON c.k = i * i % 6;
WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1500)
INSERT INTO orders SELECT i, 1 + i * 37 % 120, CASE WHEN i > 1470 THEN 'new' WHEN i % 17 = 0 THEN 'returned' WHEN i % 5 = 0 THEN 'paid' ELSE 'shipped' END,
  datetime('2025-01-01', '+' || CAST(698 * sqrt(i / 1500.0) AS INTEGER) || ' days', '+' || (i * 53 % 1440) || ' minutes') FROM n;
WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 3)
INSERT INTO order_items (order_id, product_id, quantity, price)
  SELECT o.id, p.id, 1 + (o.id + n.i) % 3, p.price FROM orders o JOIN n ON n.i <= 1 + o.id % 3 JOIN products p ON p.id = 1 + (o.id * 5 + n.i * 7) % 12;
CREATE VIEW order_totals AS SELECT o.id, c.name AS customer, c.city, o.status, o.placed_at, round(sum(i.quantity * i.price), 2) AS total
  FROM orders o JOIN customers c ON c.id = o.customer_id JOIN order_items i ON i.order_id = o.id GROUP BY o.id;
ANALYZE;`

export const FIRST_QUERY = `-- What each category sold in each month. To draw it, choose Chart below the rows.
SELECT strftime('%Y-%m', o.placed_at) AS month, p.category, round(sum(i.quantity * i.price), 2) AS sales
FROM order_items i
JOIN orders o ON o.id = i.order_id
JOIN products p ON p.id = i.product_id
GROUP BY month, p.category
ORDER BY month;`
