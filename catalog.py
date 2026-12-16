"""Build the lab's read-only lookup from public card data, never a user database."""
import gzip, json, sqlite3, sys
from pathlib import Path

root = Path(sys.argv[1])
with gzip.open(root/'default-cards.jsonl.gz') as bulk:
    prices = {card['id']:card.get('prices', {}) for card in map(json.loads, bulk)}
rows = json.loads((root/'printing_index.json').read_bytes())
db = sqlite3.connect('catalog.new')
db.execute('DROP TABLE IF EXISTS cards')
db.execute('CREATE TABLE cards(id TEXT PRIMARY KEY, name TEXT, data TEXT)')
for c in rows.values():
    uid = c['id']
    p = prices.get(uid, {})
    obj = dict(id='mtg-'+uid, scryfall_id=uid, name=c['name'], set_id=c['set'], set_name=c.get('set_name'),
               number=c['num'], image_url=c.get('image'), price_currency='USD', price_normal=p.get('usd'),
               price_holofoil=p.get('usd_foil'), price_trend=p.get('usd') or p.get('usd_foil'))
    db.execute('INSERT OR REPLACE INTO cards VALUES(?,?,?)', (uid,c['name'],json.dumps(obj)))
db.execute('CREATE INDEX names ON cards(name)')
db.commit()
print(db.execute('SELECT count(*) FROM cards').fetchone())
db.close()
Path('catalog.new').replace('catalog.db')
