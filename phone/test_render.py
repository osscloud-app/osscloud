"""Tests for phone/render.py:  python3 -m unittest discover -s phone -p 'test_*.py'"""
import os
import unittest

import render

HERE = os.path.dirname(os.path.abspath(__file__))
REGIONS = render.read_regions(os.path.join(HERE, "regions.txt"))
# A made-up region inside country code 1, and a refused prefix.
TEST_REGIONS = [("1555", "SOUTH"), ("1900", "refuse")]
SERVER = {"publicIp": "203.0.113.5", "wsBind": "172.17.0.1", "host": "phone.example.com",
          "tlsPort": "5061", "rtpStart": "20000", "rtpEnd": "20199", "wsPort": "8088"}


def line(**over):
    base = {"n": "1", "email": "Pat@Example.com", "user": "acme-pat", "secret": "s3cret-pass",
            "web": "a" * 32, "numbers": ["+12125550100", "+15555550100"]}
    base.update(over)
    return base


def data(*lines, ws="acme", carrier="sip.example.com", notice=True, **extra):
    w = {"id": ws, "carrier": carrier, "notice": notice, "lines": list(lines)}
    w.update(extra)
    return {"server": SERVER, "workspaces": [w]}


class RenderTest(unittest.TestCase):
    def test_country_codes(self):
        for digits, cc in [("12125550100", "1"), ("442079460000", "44"), ("74951234567", "7"),
                           ("353123456789", "353"), ("61212345678", "61"), ("8613812345678", "86"),
                           ("97143123456", "971")]:
            self.assertEqual(render.country_code(digits), cc, digits)

    def test_regions_file(self):
        regions = dict(REGIONS)
        self.assertTrue(all(p.isdigit() for p in regions))
        self.assertEqual(regions["1900"], "refuse")
        self.assertEqual(render.country_code("1900"), "1")

    def test_line(self):
        conf, out = render.render(data(line()), TEST_REGIONS)
        pj = conf["pjsip.conf"]
        self.assertIn("[acme-1-line](line)", pj)
        self.assertIn("username = acme-pat", pj)
        self.assertIn("client_uri = sip:acme-pat@sip.example.com:5061", pj)
        self.assertIn("set_var = PHONE_EMAIL=pat@example.com", pj)
        self.assertIn("set_var = PHONE_DIAL=dial-acme-1", pj)
        self.assertIn("set_var = PHONE_DIAL_PREFIX=\n", pj)
        self.assertIn("set_var = PHONE_CC=1", pj)
        self.assertIn("[acme-1-web](web)", pj)
        self.assertIn("contact_user = acme-1-line", pj)
        self.assertIn("[acme-1-line-identify]\ntype = identify\nendpoint = acme-1-line\n"
                      "match_request_uri = /^sips?:(acme-1-line|([+]?1|0)?2125550100|([+]?1|0)?5555550100)@/", pj)
        self.assertEqual(conf["http.conf"], "bindaddr = 172.17.0.1\nbindport = 8088\n")
        self.assertEqual(conf["transport-tls.conf"], "bind = 203.0.113.5:5061\n")
        self.assertIn("ice_blacklist = 172.16.0.0/12", conf["rtp.conf"])
        self.assertIn("ice_blacklist = 100.64.0.0/10", conf["rtp.conf"])
        login = out["acme"]["lines"]["pat@example.com"]
        self.assertEqual(login["uri"], "sip:acme-1-web@phone.example.com")
        self.assertEqual(login["numbers"], ["+12125550100", "+15555550100"])
        self.assertEqual(out["acme"]["wsUrl"], "wss://phone.example.com/ws")

    def test_dial_rules(self):
        conf, out = render.render(data(line()), TEST_REGIONS)
        # The region's own number for its prefix, the other for the rest of +1.
        self.assertEqual(out["acme"]["lines"]["pat@example.com"]["dial"],
                         [["1555", "+15555550100"], ["1900", None], ["1", "+12125550100"]])
        dial = conf["dial.conf"]
        self.assertIn("[dial-acme-1]\n", dial)
        self.assertIn("exten => _1555NXXXXXX,1,Set(PHONE_FROM=+15555550100)\n same => n,Goto(phone-call,${EXTEN},1)", dial)
        self.assertIn("exten => _1900NXXXXXX,1,Goto(phone-call,refused,1)", dial)
        self.assertIn("exten => _1NXXNXXXXXX,1,Set(PHONE_FROM=+12125550100)", dial)

    def test_one_number_serves_its_country(self):
        _, out = render.render(data(line(numbers=["+15555550100"])), TEST_REGIONS)
        self.assertEqual(out["acme"]["lines"]["pat@example.com"]["dial"], [["1900", None], ["1", "+15555550100"]])

    def test_other_countries(self):
        conf, out = render.render(data(line(numbers=["+442079460000", "+12125550100"]), dialCodes=["61"], carrierPrefix="+"), TEST_REGIONS)
        self.assertEqual(out["acme"]["lines"]["pat@example.com"]["dial"],
                         [["1900", None], ["44", "+442079460000"], ["61", "+442079460000"], ["1", "+12125550100"]])
        self.assertIn("exten => _44X.,1,Set(PHONE_FROM=+442079460000)", conf["dial.conf"])
        self.assertIn("set_var = PHONE_CC=44", conf["pjsip.conf"])
        self.assertIn("set_var = PHONE_DIAL_PREFIX=+", conf["pjsip.conf"])
        self.assertIn("([+]?44|0)?2079460000", conf["pjsip.conf"])

    def test_shipped_regions(self):
        _, out = render.render(data(line(numbers=["+12125550100", "+16135550100"])), REGIONS)
        rules = dict(map(tuple, out["acme"]["lines"]["pat@example.com"]["dial"]))
        self.assertEqual(rules["1"], "+12125550100")
        self.assertEqual(rules["1613"], "+16135550100")
        self.assertIsNone(rules["1900"])

    def test_notice(self):
        self.assertIn("set_var = PHONE_NOTICE=yes", render.render(data(line()), TEST_REGIONS)[0]["pjsip.conf"])
        off = render.render(data(line(), notice=False), TEST_REGIONS)[0]["pjsip.conf"]
        self.assertEqual(off.count("set_var = PHONE_NOTICE=no"), 2, "on the carrier line and the browser")

    def test_refusals(self):
        bad = [
            line(numbers=[]),
            line(numbers=["2125550100"]),      # no + and country code
            line(numbers=["+11235550100"]),    # not a valid +1 number
            line(numbers=["+4412"]),           # too short
            line(secret="has;semicolon"),      # would end the config line
            line(secret="short"),
            line(user="bad user;x"),
            line(email="not-an-email"),
            line(web="nothex"),
        ]
        for ln in bad:
            with self.assertRaises(render.Bad, msg=str(ln)):
                render.render(data(ln), TEST_REGIONS)
        with self.assertRaises(render.Bad):
            render.render(data(line(), line(n="2")), TEST_REGIONS)  # same email twice
        with self.assertRaises(render.Bad):
            render.render(data(line(), carrier="bad host;x"), TEST_REGIONS)
        with self.assertRaises(render.Bad):
            render.render(data(line(), ws="Acme"), TEST_REGIONS)
        with self.assertRaises(render.Bad):
            render.render(data(line(), dialCodes=["4"]), TEST_REGIONS)  # not a country code
        with self.assertRaises(render.Bad):
            render.render(data(line(), carrierPrefix="0;1"), TEST_REGIONS)


if __name__ == "__main__":
    unittest.main()
