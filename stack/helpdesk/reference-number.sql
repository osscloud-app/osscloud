-- Ticket references as short random codes (K7Q2MX) instead of Libredesk's
-- counter (100, 101, ...). Applied by scripts/setup-helpdesk.sh after Libredesk is up;
-- re-run it after a Libredesk upgrade in case one restores the counter.
--
-- Libredesk calls generate_reference_number('') for every new conversation
-- (email and chat) and keeps the result as text (unique).
--
-- 6 characters from 31 (A-Z and 2-9 without the look-alikes 0/O, 1/I/L):
-- about 887 million codes. Each is checked against existing tickets first.
CREATE OR REPLACE FUNCTION generate_reference_number(prefix TEXT)
RETURNS TEXT AS $$
DECLARE
    alphabet CONSTANT TEXT := 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
    ref TEXT;
BEGIN
    LOOP
        ref := coalesce(prefix, '');
        FOR i IN 1..6 LOOP
            ref := ref || substr(alphabet, 1 + floor(random() * length(alphabet))::int, 1);
        END LOOP;
        EXIT WHEN NOT EXISTS (SELECT 1 FROM conversations WHERE reference_number = ref);
    END LOOP;
    RETURN ref;
END;
$$ LANGUAGE plpgsql;
