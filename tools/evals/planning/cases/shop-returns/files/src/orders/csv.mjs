// The orders of a month as CSV.
export function ordersCsv(orders) {
  const rows = orders.map((order) => `${order.id},${order.date},${order.total}`);
  return ["id,date,total", ...rows].join("\n");
}
