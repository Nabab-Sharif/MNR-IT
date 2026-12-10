CREATE POLICY "super admin updates activity notifications"
  ON public.activity_log FOR UPDATE TO authenticated
  USING (public.is_super_admin(auth.uid()))
  WITH CHECK (public.is_super_admin(auth.uid()));
