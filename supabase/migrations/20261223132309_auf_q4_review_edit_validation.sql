CREATE OR REPLACE FUNCTION public.auf_review_edit_q4_receipt(p_session_token uuid,p_receipt_number integer,p_line_no integer DEFAULT NULL,p_description text DEFAULT NULL,p_unit text DEFAULT NULL,p_quantity numeric DEFAULT NULL,p_unit_price numeric DEFAULT NULL,p_branch text DEFAULT NULL,p_receipt_date date DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE
  r public.auf_maintenance_receipts%rowtype;
  v_first smallint; v_last smallint; v_index integer;
  v_item jsonb; v_old jsonb; v_items jsonb; v_data jsonb;
  v_sub numeric; v_qty numeric; v_vat numeric; v_wh numeric; v_scope_total numeric;
BEGIN
  PERFORM public._assert_auf_share_permission(p_session_token,'review');
  SELECT first_receipt_number,last_receipt_number INTO v_first,v_last FROM public._auf_review_bounds(p_session_token);
  IF v_first<>121 OR v_last<>207 OR p_receipt_number NOT BETWEEN v_first AND v_last THEN
    RAISE EXCEPTION 'receipt_edit_scope_denied';
  END IF;
  SELECT * INTO STRICT r FROM public.auf_maintenance_receipts WHERE receipt_number=p_receipt_number AND review_data->>'project_code'='AUF-Q4-2026' FOR UPDATE;
  IF EXISTS(SELECT 1 FROM public.auf_receipt_reviews WHERE receipt_id=r.id AND status='completed' AND review_result='correct') THEN
    RAISE EXCEPTION 'receipt_already_approved';
  END IF;
  v_items:=r.items;
  v_data:=r.review_data;
  IF p_line_no IS NOT NULL THEN
    IF p_line_no<1 OR p_description IS NULL OR length(btrim(p_description)) NOT BETWEEN 1 AND 1000 OR p_unit IS NULL OR p_unit NOT IN ('عدد','مقطوعية','م.ط','م²','م2') OR p_quantity IS NULL OR p_unit_price IS NULL OR p_quantity <=0 OR p_quantity>100000 OR p_unit_price<=0 OR p_unit_price>10000000 OR (p_unit='مقطوعية' AND p_quantity<>1) THEN RAISE EXCEPTION 'invalid_item_data'; END IF;
    SELECT (a.ordinality-1)::int,a.value INTO v_index,v_item FROM jsonb_array_elements(r.items) WITH ORDINALITY a WHERE (a.value->>'line_no')::int=p_line_no;
    IF v_item IS NULL OR coalesce((v_item->>'excluded')::boolean,false) THEN RAISE EXCEPTION 'excluded_or_unknown_item'; END IF;
    v_old:=v_item;
    v_item:=v_item||jsonb_build_object('description',btrim(p_description),'unit',p_unit,'quantity',p_quantity,'unit_price',p_unit_price,'total',round(p_quantity*p_unit_price,2),'status','معدل للمراجعة','pricing_note',coalesce(v_old->>'pricing_note','')||'؛ تعديل المراجع');
    v_items:=jsonb_set(v_items,ARRAY[v_index::text],v_item);
    v_data:=jsonb_set(v_data,'{edit_history}',coalesce(v_data->'edit_history','[]'::jsonb)||jsonb_build_array(jsonb_build_object('line_no',p_line_no,'previous',v_old,'edited_at',now())),true);
  ELSE
    IF p_branch IS NULL OR length(btrim(p_branch)) NOT BETWEEN 1 AND 200 OR p_receipt_date IS NULL OR p_receipt_date NOT BETWEEN DATE '2026-01-01' AND DATE '2026-12-31' THEN RAISE EXCEPTION 'invalid_receipt_metadata'; END IF;
    v_data:=jsonb_set(v_data,'{edit_history}',coalesce(v_data->'edit_history','[]'::jsonb)||jsonb_build_array(jsonb_build_object('previous_branch',r.branch,'previous_date',r.receipt_date,'edited_at',now())),true)||jsonb_build_object('date_estimated',false,'branch_uncertain',false);
  END IF;
  SELECT coalesce(sum((i->>'total')::numeric),0),coalesce(sum((i->>'quantity')::numeric),0) INTO v_sub,v_qty FROM jsonb_array_elements(v_items) i;
  v_vat:=round(v_sub*.14,2);v_wh:=round(v_sub*.01,2);
  UPDATE public.auf_maintenance_receipts SET items=v_items,receipt_date=CASE WHEN p_line_no IS NULL THEN p_receipt_date ELSE r.receipt_date END,branch=CASE WHEN p_line_no IS NULL THEN btrim(p_branch) ELSE r.branch END,total_quantity=v_qty,subtotal=v_sub,vat_14=v_vat,withholding_1=v_wh,net_total=v_sub+v_vat-v_wh,review_data=v_data,review_status='pending',updated_at=now()
  WHERE id=r.id RETURNING * INTO r;
  RETURN jsonb_build_object('id',r.id,'receipt_number',r.receipt_number,'receipt_code',r.receipt_code,'receipt_date',r.receipt_date,'branch',r.branch,'items_count',r.items_count,'items',r.items,'total_quantity',r.total_quantity,'subtotal',r.subtotal,'vat_14',r.vat_14,'total_with_vat',r.subtotal+r.vat_14,'withholding_1',r.withholding_1,'net_total',r.net_total);
END $$;
REVOKE ALL ON FUNCTION public.auf_review_edit_q4_receipt(uuid,integer,integer,text,text,numeric,numeric,text,date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.auf_review_edit_q4_receipt(uuid,integer,integer,text,text,numeric,numeric,text,date) TO anon, authenticated;