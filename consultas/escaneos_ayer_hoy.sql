-- Códigos escaneados ayer y hoy, con su caja, cartón y PO (hora tal como está en la BD).
SELECT
  to_char(e.created_at, 'YYYY-MM-DD HH24:MI:SS') AS hora,
  cq.codigo_qr,
  split_part(cq.codigo_qr, '/Q/', 2)             AS token,
  ca.codigo_caja                                  AS caja,
  c.carton_id                                     AS carton,
  po.po_number                                    AS po,
  s.sku_number                                    AS sku,
  s.size                                          AS talla,
  cq.estado                                       AS estado_qr,
  u.nombre                                        AS escaneado_por
FROM escaneos e
JOIN codigos_qr cq           ON cq.id = e.codigo_qr_id
LEFT JOIN cajas ca           ON ca.id = e.caja_id
LEFT JOIN cartones c         ON c.id = COALESCE(ca.carton_id, e.carton_id)
LEFT JOIN purchase_orders po ON po.id = c.po_id
LEFT JOIN skus s             ON s.id = cq.sku_id
LEFT JOIN users u            ON u.id = e.created_by
WHERE e.created_at >= current_date - 1
ORDER BY e.created_at, ca.codigo_caja;
