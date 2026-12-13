-- Evidence of past cross-book writes (read-only)
--
-- Before the book-access fix a caller could write into a book they had no
-- access to (a smuggled body bookId), point their own rows at another book's
-- accounts, customers, vendors and so on, and supply any author id. This lists
-- every row that shows one of those signatures. It only reads.
--
-- Run it against a restored backup or a read replica, never the production
-- primary. The read-only transaction makes Postgres refuse any write.
--
-- Columns: finding, row_id, book_id (the book the row lives in), other_id (the
-- foreign book, or the author who is not a member of book_id), at (when known)

begin transaction read only;

with xref as (
  -- Ledger lines posted to an account, or tagged with a tax jurisdiction, of another book
  select 'journal_line.account_id' as finding, jl.id as row_id, je.book_id, a.book_id::text as other_id, je.created_at as at
  from journal_line jl join journal_entry je on je.id = jl.journal_entry_id join account a on a.id = jl.account_id
  where a.book_id <> je.book_id
  union all
  select 'journal_line.tax_jurisdiction_id', jl.id, je.book_id, tj.book_id::text, je.created_at
  from journal_line jl join journal_entry je on je.id = jl.journal_entry_id join tax_jurisdiction tj on tj.id = jl.tax_jurisdiction_id
  where tj.book_id <> je.book_id
  union all
  select 'journal_entry.vendor_id', je.id, je.book_id, v.book_id::text, je.created_at
  from journal_entry je join vendor v on v.id = je.vendor_id where v.book_id <> je.book_id
  union all
  select 'journal_line_tag.tag_id', jlt.journal_line_id, je.book_id, tg.book_id::text, je.created_at
  from journal_line_tag jlt join journal_line jl on jl.id = jlt.journal_line_id join journal_entry je on je.id = jl.journal_entry_id
  join tag t on t.id = jlt.tag_id join tag_group tg on tg.id = t.tag_group_id
  where tg.book_id <> je.book_id
  union all
  select 'journal_line_project.project_id', jlp.journal_line_id, je.book_id, p.book_id::text, je.created_at
  from journal_line_project jlp join journal_line jl on jl.id = jlp.journal_line_id join journal_entry je on je.id = jl.journal_entry_id
  join project p on p.id = jlp.project_id where p.book_id <> je.book_id
  union all
  -- Sales documents
  select 'invoice.customer_id', i.id, i.book_id, c.book_id::text, i.created_at
  from invoice i join customer c on c.id = i.customer_id where c.book_id <> i.book_id
  union all
  select 'invoice_line.income_account_id', il.id, i.book_id, a.book_id::text, i.created_at
  from invoice_line il join invoice i on i.id = il.invoice_id join account a on a.id = il.income_account_id where a.book_id <> i.book_id
  union all
  select 'invoice_line.tax_jurisdiction_id', il.id, i.book_id, tj.book_id::text, i.created_at
  from invoice_line il join invoice i on i.id = il.invoice_id join tax_jurisdiction tj on tj.id in (il.tax_jurisdiction_id, il.secondary_tax_jurisdiction_id)
  where tj.book_id <> i.book_id
  union all
  select 'invoice_line.inventory_item_id', il.id, i.book_id, ii.book_id::text, i.created_at
  from invoice_line il join invoice i on i.id = il.invoice_id join inventory_item ii on ii.id = il.inventory_item_id where ii.book_id <> i.book_id
  union all
  select 'credit_memo.customer_id', cm.id, cm.book_id, c.book_id::text, cm.created_at
  from credit_memo cm join customer c on c.id = cm.customer_id where c.book_id <> cm.book_id
  union all
  select 'credit_memo_line.account_or_tax', cml.id, cm.book_id, coalesce(a.book_id, tj.book_id)::text, cm.created_at
  from credit_memo_line cml join credit_memo cm on cm.id = cml.credit_memo_id
  left join account a on a.id = cml.income_account_id and a.book_id <> cm.book_id
  left join tax_jurisdiction tj on tj.id = cml.tax_jurisdiction_id and tj.book_id <> cm.book_id
  where a.id is not null or tj.id is not null
  union all
  select 'estimate.customer_id', e.id, e.book_id, c.book_id::text, e.created_at
  from estimate e join customer c on c.id = e.customer_id where c.book_id <> e.book_id
  union all
  select 'estimate_line.account_or_tax', el.id, e.book_id, coalesce(a.book_id, tj.book_id)::text, e.created_at
  from estimate_line el join estimate e on e.id = el.estimate_id
  left join account a on a.id = el.income_account_id and a.book_id <> e.book_id
  left join tax_jurisdiction tj on tj.id = el.tax_jurisdiction_id and tj.book_id <> e.book_id
  where a.id is not null or tj.id is not null
  union all
  select 'recurring_invoice.customer_id', ri.id, ri.book_id, c.book_id::text, ri.created_at
  from recurring_invoice ri join customer c on c.id = ri.customer_id where c.book_id <> ri.book_id
  union all
  select 'recurring_invoice_line.account_or_tax', ril.id, ri.book_id, coalesce(a.book_id, tj.book_id)::text, ri.created_at
  from recurring_invoice_line ril join recurring_invoice ri on ri.id = ril.recurring_invoice_id
  left join account a on a.id = ril.income_account_id and a.book_id <> ri.book_id
  left join tax_jurisdiction tj on tj.id = ril.tax_jurisdiction_id and tj.book_id <> ri.book_id
  where a.id is not null or tj.id is not null
  union all
  select 'time_entry.customer_or_item', te.id, te.book_id, coalesce(c.book_id, ii.book_id)::text, te.created_at
  from time_entry te
  left join customer c on c.id = te.customer_id and c.book_id <> te.book_id
  left join inventory_item ii on ii.id = te.service_item_id and ii.book_id <> te.book_id
  where c.id is not null or ii.id is not null
  union all
  select 'customer.price_level_id', c.id, c.book_id, pl.book_id::text, c.created_at
  from customer c join price_level pl on pl.id = c.price_level_id where pl.book_id <> c.book_id
  union all
  -- Purchase documents
  select 'bill.vendor_id', b.id, b.book_id, v.book_id::text, b.created_at
  from bill b join vendor v on v.id = b.vendor_id where v.book_id <> b.book_id
  union all
  select 'bill_line.account_or_tax', bl.id, b.book_id, coalesce(a.book_id, tj.book_id)::text, b.created_at
  from bill_line bl join bill b on b.id = bl.bill_id
  left join account a on a.id = bl.expense_account_id and a.book_id <> b.book_id
  left join tax_jurisdiction tj on tj.id = bl.tax_jurisdiction_id and tj.book_id <> b.book_id
  where a.id is not null or tj.id is not null
  union all
  select 'vendor_credit.vendor_id', vc.id, vc.book_id, v.book_id::text, vc.created_at
  from vendor_credit vc join vendor v on v.id = vc.vendor_id where v.book_id <> vc.book_id
  union all
  select 'vendor_credit_line.account_or_tax', vcl.id, vc.book_id, coalesce(a.book_id, tj.book_id)::text, vc.created_at
  from vendor_credit_line vcl join vendor_credit vc on vc.id = vcl.vendor_credit_id
  left join account a on a.id = vcl.expense_account_id and a.book_id <> vc.book_id
  left join tax_jurisdiction tj on tj.id = vcl.tax_jurisdiction_id and tj.book_id <> vc.book_id
  where a.id is not null or tj.id is not null
  union all
  select 'purchase_order.vendor_id', po.id, po.book_id, v.book_id::text, po.created_at
  from purchase_order po join vendor v on v.id = po.vendor_id where v.book_id <> po.book_id
  union all
  select 'purchase_order_line.account_or_tax', pol.id, po.book_id, coalesce(a.book_id, tj.book_id)::text, po.created_at
  from purchase_order_line pol join purchase_order po on po.id = pol.purchase_order_id
  left join account a on a.id = pol.expense_account_id and a.book_id <> po.book_id
  left join tax_jurisdiction tj on tj.id = pol.tax_jurisdiction_id and tj.book_id <> po.book_id
  where a.id is not null or tj.id is not null
  union all
  -- Configuration that later posts to the ledger
  select 'tax_jurisdiction.tax_payable_account_id', tj.id, tj.book_id, a.book_id::text, tj.created_at
  from tax_jurisdiction tj join account a on a.id = tj.tax_payable_account_id where a.book_id <> tj.book_id
  union all
  select 'loan.accounts', l.id, l.book_id, a.book_id::text, l.created_at
  from loan l join account a on a.id in (l.liability_account_id, l.interest_account_id, l.payment_account_id) where a.book_id <> l.book_id
  union all
  select 'fixed_asset.accounts', fa.id, fa.book_id, a.book_id::text, fa.created_at
  from fixed_asset fa join account a on a.id in (fa.asset_account_id, fa.depreciation_expense_account_id, fa.accumulated_depreciation_account_id)
  where a.book_id <> fa.book_id
  union all
  select 'inventory_item.accounts', ii.id, ii.book_id, a.book_id::text, ii.created_at
  from inventory_item ii join account a on a.id in (ii.asset_account_id, ii.cogs_account_id, ii.income_account_id) where a.book_id <> ii.book_id
  union all
  select 'account_mapping.accounts', am.id, am.book_id, a.book_id::text, am.created_at
  from account_mapping am join account a on a.id in (am.debit_account_id, am.credit_account_id) where a.book_id <> am.book_id
  union all
  select 'categorization_rule.accounts', cr.id, cr.book_id, a.book_id::text, cr.created_at
  from categorization_rule cr join account a on a.id in (cr.debit_account_id, cr.credit_account_id) where a.book_id <> cr.book_id
  union all
  select 'categorization_rule_split.account_id', crs.id, cr.book_id, a.book_id::text, cr.created_at
  from categorization_rule_split crs join categorization_rule cr on cr.id = crs.rule_id join account a on a.id = crs.account_id
  where a.book_id <> cr.book_id
  union all
  select 'recurring_transaction.accounts', rt.id, rt.book_id, a.book_id::text, rt.created_at
  from recurring_transaction rt join account a on a.id in (rt.account_id, rt.counter_account_id) where a.book_id <> rt.book_id
  union all
  -- Links and metadata
  select 'account.parent_id', ch.id, ch.book_id, p.book_id::text, ch.created_at
  from account ch join account p on p.id = ch.parent_id where p.book_id <> ch.book_id
  union all
  select 'budget.account_id', bu.id, bu.book_id, a.book_id::text, bu.created_at
  from budget bu join account a on a.id = bu.account_id where a.book_id <> bu.book_id
  union all
  select 'savings_goal.account_id', sg.id, sg.book_id, a.book_id::text, sg.created_at
  from savings_goal sg join account a on a.id = sg.account_id where a.book_id <> sg.book_id
  union all
  select 'reconciliation_statement.account_id', rs.id, rs.book_id, a.book_id::text, rs.created_at
  from reconciliation_statement rs join account a on a.id = rs.account_id where a.book_id <> rs.book_id
  union all
  select 'connected_account.account_id', ca.id, ca.book_id, a.book_id::text, ca.created_at
  from connected_account ca join account a on a.id = ca.account_id where a.book_id <> ca.book_id
  union all
  select 'rd_expense.project_id', rd.id, rd.book_id, p.book_id::text, rd.created_at
  from rd_expense rd join project p on p.id = rd.project_id where p.book_id <> rd.book_id
  union all
  select 'mileage_log.vehicle_id', ml.id, ml.book_id, ve.book_id::text, ml.created_at
  from mileage_log ml join vehicle ve on ve.id = ml.vehicle_id where ve.book_id <> ml.book_id
  union all
  select 'crypto_lot.journal_entry_id', cl.id, ca2.book_id, je.book_id::text, cl.created_at
  from crypto_lot cl join crypto_asset ca2 on ca2.id = cl.crypto_asset_id join journal_entry je on je.id = cl.journal_entry_id
  where je.book_id <> ca2.book_id
  union all
  select 'attachment.journal_entry_id', att.id, att.book_id, je.book_id::text, att.created_at
  from attachment att join journal_entry je on je.id = att.journal_entry_id where je.book_id <> att.book_id
  union all
  select 'document.vendor_id', d.id, d.book_id, v.book_id::text, d.created_at
  from document d join vendor v on v.id = d.vendor_id where v.book_id <> d.book_id
  union all
  select 'custom_field_value.definition_id', cfv.id, cfv.book_id, cfd.book_id::text, cfv.created_at
  from custom_field_value cfv join custom_field_definition cfd on cfd.id = cfv.definition_id where cfd.book_id <> cfv.book_id
  union all
  select 'custom_field_value.entity_id', cfv.id, cfv.book_id, coalesce(c.book_id, i.book_id, v.book_id, ii.book_id)::text, cfv.created_at
  from custom_field_value cfv join custom_field_definition cfd on cfd.id = cfv.definition_id
  left join customer c on cfd.entity_type = 'customer' and c.id = cfv.entity_id
  left join invoice i on cfd.entity_type = 'invoice' and i.id = cfv.entity_id
  left join vendor v on cfd.entity_type = 'vendor' and v.id = cfv.entity_id
  left join inventory_item ii on cfd.entity_type = 'item' and ii.id = cfv.entity_id
  where coalesce(c.book_id, i.book_id, v.book_id, ii.book_id) is distinct from cfv.book_id
),
authors as (
  -- Author ids that are not members of the book they acted on (spoofed or
  -- written by an outsider). System and legacy placeholder values are skipped
  select 'accounting_period.closed_by' as finding, ap.id as row_id, ap.book_id, ap.closed_by as other_id, ap.closed_at as at
  from accounting_period ap
  where ap.closed_by is not null
    and ap.closed_by not in ('manual', 'unknown')
    and ap.closed_by not like 'system:%'
    and not exists (select 1 from book_access ba where ba.book_id = ap.book_id and ba.user_id = ap.closed_by)
  union all
  select 'reconciliation_queue.reviewed_by', rq.id, rq.book_id, rq.reviewed_by, rq.reviewed_at
  from reconciliation_queue rq
  where rq.reviewed_by is not null
    and not exists (select 1 from book_access ba where ba.book_id = rq.book_id and ba.user_id = rq.reviewed_by)
  union all
  select 'attachment.created_by', att.id, att.book_id, att.created_by, att.created_at
  from attachment att
  where att.created_by <> 'unknown'
    and not exists (select 1 from book_access ba where ba.book_id = att.book_id and ba.user_id = att.created_by)
  union all
  select 'document.created_by', d.id, d.book_id, d.created_by, d.created_at
  from document d
  where d.created_by <> 'unknown'
    and not exists (select 1 from book_access ba where ba.book_id = d.book_id and ba.user_id = d.created_by)
)
select finding, row_id, book_id, other_id, at from xref
union all
select finding, row_id, book_id, other_id, at from authors
order by finding, at nulls last;

rollback;
