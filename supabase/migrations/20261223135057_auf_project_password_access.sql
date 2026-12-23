-- Project-specific password access. Secrets are provisioned separately; no passwords in source.
CREATE SCHEMA IF NOT EXISTS auf_review_private;
REVOKE ALL ON SCHEMA auf_review_private FROM PUBLIC, anon, authenticated;
CREATE TABLE auf_review_private.project_credentials (
  project_code text PRIMARY KEY CHECK (project_code ~ '^AUF-Q[1-4]-[0-9]{4}$'),
  share_link_id uuid NOT NULL UNIQUE REFERENCES public.share_links(id) ON DELETE CASCADE,
  password_hash text NOT NULL,
  failed_attempts integer NOT NULL DEFAULT 0 CHECK (failed_attempts >= 0),
  locked_until timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE auf_review_private.project_credentials ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON auf_review_private.project_credentials FROM PUBLIC, anon, authenticated;

-- Admin-only provisioning; replace a bearer link with password access while preserving existing review sessions.
CREATE FUNCTION public.set_auf_review_project_password(p_project_code text,p_share_link_id uuid,p_password text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_code text:=upper(btrim(p_project_code)); v_random text;
BEGIN
  IF v_code IS NULL OR v_code !~ '^AUF-Q[1-4]-[0-9]{4}$' OR p_password IS NULL OR octet_length(p_password) NOT BETWEEN 8 AND 72 THEN
    RAISE EXCEPTION 'invalid_review_project_password';
  END IF;
  PERFORM 1 FROM public.share_links WHERE id=p_share_link_id AND resource='auf_receipts_review' AND is_active AND revoked_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'review_project_not_found'; END IF;
  INSERT INTO auf_review_private.project_credentials(project_code,share_link_id,password_hash)
  VALUES(v_code,p_share_link_id,extensions.crypt(p_password,extensions.gen_salt('bf',10)))
  ON CONFLICT(project_code) DO UPDATE SET password_hash=excluded.password_hash,failed_attempts=0,locked_until=NULL,updated_at=now()
  WHERE auf_review_private.project_credentials.share_link_id=excluded.share_link_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'review_project_code_already_used'; END IF;
  v_random:=encode(extensions.gen_random_bytes(32),'hex');
  UPDATE public.share_links SET token_hash=encode(extensions.digest(v_random,'sha256'),'hex'),token_hint=right(v_random,8) WHERE id=p_share_link_id;
END $$;
REVOKE ALL ON FUNCTION public.set_auf_review_project_password(text,uuid,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.set_auf_review_project_password(text,uuid,text) TO service_role;

-- Password validation is deliberately available to unauthenticated reviewers. The private hash is never returned.
CREATE FUNCTION public.redeem_auf_project_password(p_project_code text,p_password text,p_device_id text,p_device_name text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE
  v_c auf_review_private.project_credentials%rowtype;
  v_l public.share_links%rowtype;
  v_session public.share_access_sessions%rowtype;
  v_device text:=btrim(p_device_id);
  v_count integer;
  v_expiry timestamptz;
BEGIN
  IF p_project_code IS NULL OR length(p_project_code)>32 OR p_password IS NULL OR octet_length(p_password) NOT BETWEEN 1 AND 72 OR v_device IS NULL OR length(v_device) NOT BETWEEN 8 AND 200 THEN
    RETURN jsonb_build_object('ok',false,'error','password_invalid');
  END IF;
  SELECT * INTO v_c FROM auf_review_private.project_credentials WHERE project_code=upper(btrim(p_project_code)) FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok',false,'error','password_invalid'); END IF;
  IF v_c.locked_until>now() THEN RETURN jsonb_build_object('ok',false,'error','password_rate_limited'); END IF;
  IF v_c.locked_until IS NOT NULL THEN
    UPDATE auf_review_private.project_credentials SET failed_attempts=0,locked_until=NULL WHERE project_code=v_c.project_code;
    v_c.failed_attempts:=0;
  END IF;
  IF extensions.crypt(p_password,v_c.password_hash) IS DISTINCT FROM v_c.password_hash THEN
    UPDATE auf_review_private.project_credentials SET failed_attempts=v_c.failed_attempts+1,locked_until=CASE WHEN v_c.failed_attempts+1>=10 THEN now()+interval '5 minutes' ELSE NULL END WHERE project_code=v_c.project_code;
    RETURN jsonb_build_object('ok',false,'error','password_invalid');
  END IF;
  UPDATE auf_review_private.project_credentials SET failed_attempts=0,locked_until=NULL WHERE project_code=v_c.project_code;
  SELECT * INTO v_l FROM public.share_links WHERE id=v_c.share_link_id AND resource='auf_receipts_review' AND is_active AND revoked_at IS NULL FOR UPDATE;
  IF NOT FOUND OR (v_l.expires_at IS NOT NULL AND v_l.expires_at<=now()) THEN RETURN jsonb_build_object('ok',false,'error','share_link_expired'); END IF;
  IF NOT EXISTS(SELECT 1 FROM public.share_devices WHERE share_link_id=v_l.id AND device_id=v_device AND revoked_at IS NULL) THEN
    IF EXISTS(SELECT 1 FROM public.share_devices WHERE share_link_id=v_l.id AND device_id=v_device AND revoked_at IS NOT NULL) THEN RETURN jsonb_build_object('ok',false,'error','share_device_revoked'); END IF;
    SELECT count(*) INTO v_count FROM public.share_devices WHERE share_link_id=v_l.id AND revoked_at IS NULL;
    IF v_l.max_devices IS NOT NULL AND v_count>=v_l.max_devices THEN RETURN jsonb_build_object('ok',false,'error','share_device_limit_reached'); END IF;
    INSERT INTO public.share_devices(share_link_id,device_id,device_name) VALUES(v_l.id,v_device,nullif(left(btrim(p_device_name),180),''));
  ELSE
    UPDATE public.share_devices SET last_seen_at=now(),device_name=coalesce(nullif(left(btrim(p_device_name),180),''),device_name) WHERE share_link_id=v_l.id AND device_id=v_device;
  END IF;
  v_expiry:=least(coalesce(v_l.expires_at,now()+interval '30 days'),now()+interval '30 days');
  INSERT INTO public.share_access_sessions(share_link_id,device_id,expires_at) VALUES(v_l.id,v_device,v_expiry)
  ON CONFLICT(share_link_id,device_id) DO UPDATE SET expires_at=excluded.expires_at,last_seen_at=now(),revoked_at=NULL RETURNING * INTO v_session;
  UPDATE public.share_links SET open_count=open_count+1,last_opened_at=now() WHERE id=v_l.id;
  RETURN jsonb_build_object('ok',true,'session_token',v_session.id,'project_code',v_c.project_code,'resource',v_l.resource,'permissions',v_l.permissions,'expires_at',v_session.expires_at,'first_receipt_number',v_l.first_receipt_number,'last_receipt_number',v_l.last_receipt_number,'target_path','/receipts','device_id',v_session.device_id);
END $$;
REVOKE ALL ON FUNCTION public.redeem_auf_project_password(text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.redeem_auf_project_password(text,text,text,text) TO anon,authenticated;

-- Verify the requested project against the actual server-side access session on reload.
CREATE OR REPLACE FUNCTION public.validate_auf_share_session(p_session_token uuid,p_device_id text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_link_id uuid; v_s public.share_access_sessions%rowtype; v_l public.share_links%rowtype; v_code text;
BEGIN
  v_link_id:=public._assert_auf_share_session(p_session_token);
  SELECT * INTO v_s FROM public.share_access_sessions WHERE id=p_session_token;
  IF p_device_id IS NOT NULL AND btrim(p_device_id)<>v_s.device_id THEN RAISE EXCEPTION 'share_device_mismatch'; END IF;
  SELECT * INTO v_l FROM public.share_links WHERE id=v_link_id;
  SELECT project_code INTO v_code FROM auf_review_private.project_credentials WHERE share_link_id=v_link_id;
  RETURN jsonb_build_object('ok',true,'session_token',v_s.id,'project_code',v_code,'resource',v_l.resource,'permissions',v_l.permissions,'expires_at',v_s.expires_at,'first_receipt_number',v_l.first_receipt_number,'last_receipt_number',v_l.last_receipt_number,'target_path','/receipts');
END $$;
