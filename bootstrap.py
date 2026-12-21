"""Provision a separate browser session using local Penpot administrator access.

Keeps the user's existing MCP token and never changes their password. Run on the
Docker host; only the signed browser session is retained, not the master key.
"""
import json
import os
from pathlib import Path
import subprocess
from urllib.parse import urlsplit

root = Path(__file__).resolve().parent
os.umask(0o077)

def required(name):
    value = os.environ.get(name, '').strip()
    if not value:
        raise SystemExit(f'Set {name} (see README).')
    return value

token = required('PENPOT_MCP_TOKEN')                     # Personal MCP key from Penpot → Integrations
public_uri = required('PENPOT_PUBLIC_URI').rstrip('/')    # Same value as Penpot's PENPOT_PUBLIC_URI
# Address the headless browser uses. For a plain-HTTP install use the local
# frontend (e.g. http://localhost:9001): the MCP plugin needs a secure context.
origin = os.environ.get('PENPOT_BROWSER_URI', '').strip().rstrip('/') or public_uri
# Optional: when set, the gateway starts and stops Penpot on demand. When unset,
# Penpot and the upstream MCP are expected to be always running.
compose_file = os.environ.get('PENPOT_COMPOSE_FILE', '').strip()
backend = os.environ.get('PENPOT_BACKEND_CONTAINER', 'penpot-penpot-backend-1')
port = int(os.environ.get('PENPOT_HEADLESS_PORT', '4405'))
code = r'''
(require '[app.tokens :as tokens] '[app.setup.keys :as keys]
         '[app.common.time :as time] '[app.common.json :as json])
(let [cfg {:app.setup/props {:tokens-key (keys/derive (System/getenv "PENPOT_SECRET_KEY") :salt "tokens")}}
      claims (tokens/verify cfg {:token TOKEN :iss "urn:penpot:mcp-token"})
      dburl (str "jdbc:" (System/getenv "PENPOT_DATABASE_URI"))]
  (with-open [conn (java.sql.DriverManager/getConnection dburl
                    (System/getenv "PENPOT_DATABASE_USERNAME") (System/getenv "PENPOT_DATABASE_PASSWORD"))
              q (.prepareStatement conn "select profile_id from access_token where id=? and type='mcp' and (expires_at is null or expires_at>now())")]
    (.setObject q 1 (:tid claims))
    (with-open [rs (.executeQuery q)]
      (assert (.next rs) "MCP token is not active")
      (let [uid (.getObject rs "profile_id") sid (java.util.UUID/randomUUID) now (time/now)]
        (assert (= uid (:uid claims)) "Token profile mismatch")
        (with-open [stmt (.prepareStatement conn "insert into http_session_v2 (id,profile_id,created_at,modified_at,user_agent) values (?,?,now(),now(),?)")]
          (.setObject stmt 1 sid) (.setObject stmt 2 uid)
          (.setString stmt 3 "Penpot headless MCP service") (.executeUpdate stmt))
        (println (json/encode {:profileId (str uid) :sessionId (str sid)
          :cookie (tokens/generate cfg {:iss "authentication" :aud "penpot" :sid sid :uid uid :iat now} {:kid 1 :ver 1})}))))))
'''.replace('TOKEN', json.dumps(token))
result = subprocess.run(['docker', 'exec', '-i', backend,
                         'java', '-cp', '/opt/penpot/backend/penpot.jar', 'clojure.main', '-'],
                        input=code, text=True, capture_output=True)
if result.returncode:
    # JVM errors may contain credential-bearing expressions: do not echo them.
    raise SystemExit('Session provisioning failed; inspect the bootstrap code and backend configuration.')
session = next(json.loads(line) for line in result.stdout.splitlines() if line.startswith('{'))
host = urlsplit(origin).hostname
secrets = root / 'secrets'
secrets.mkdir(mode=0o700, exist_ok=True)
state = {'cookies': [{'name': 'auth-token', 'value': session['cookie'],
    'domain': host, 'path': '/', 'expires': -1,
    'httpOnly': True, 'secure': origin.startswith('https:'), 'sameSite': 'Lax'}], 'origins': []}
(secrets / 'browser-state.json').write_text(json.dumps(state))
previous = json.loads((secrets / 'config.json').read_text()) if (secrets / 'config.json').exists() else {}
config = {'origin': origin, 'publicUri': public_uri, 'upstreamMcpUrl': 'http://127.0.0.1:4406/mcp?userToken=' + token,
          'browserWebSocketUrl': 'ws://127.0.0.1:4407', 'profileId': session['profileId'],
          'bootstrapSessionId': session['sessionId'], 'port': port,
          **({'composeFiles': [str(Path(compose_file).resolve())]} if compose_file else {'manageContainers': False}),
          'statePath': str(secrets / 'browser-state.json')}
if previous.get('document') and previous.get('profileId') == session['profileId']:
    config['document'] = previous['document']
(secrets / 'config.json').write_text(json.dumps(config, indent=2))
print('Provisioned a dedicated browser session. Private configuration saved in secrets/.')
