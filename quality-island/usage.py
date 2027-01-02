"""Compute one account's unrounded cumulative cost for the configured providers."""
import json
import ssl
import sys
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from decimal import Decimal
from pathlib import Path

FOLDER = Path(__file__).resolve().parent
TLS = ssl.create_default_context()


def account_keys(providers, provider_ids, account):
    keys = set()
    for provider in providers:
        if provider.get('id') not in provider_ids:
            continue
        entries = [(provider.get('keyName'), provider.get('key'))]
        entries.extend((entry.get('name'), entry.get('key')) for entry in provider.get('keys', []))
        keys.update(key for name, key in entries if name == account and key)
    if not keys:
        raise ValueError('Account unavailable')
    return keys


def lifetime_cost(url, k):
    request = urllib.request.Request(url, headers={
        'Authorization': 'Bearer ' + k, 'User-Agent': 'curl/8',
    })
    with urllib.request.urlopen(request, timeout=8, context=TLS) as response:
        data = json.load(response, parse_float=Decimal)
    return sum((Decimal(row.get('actual_cost') or row.get('cost') or 0)
                for row in data['model_stats'] or []), Decimal(0))


def account_spend(config, account):
    path = FOLDER / config['providersFile']
    providers = json.loads(path.read_text(encoding='utf-8-sig'))['providers']
    keys = account_keys(providers, config['providerIds'], account)
    with ThreadPoolExecutor(max_workers=len(keys)) as pool:
        return sum(pool.map(lambda key: lifetime_cost(config['usageUrl'], key), keys), Decimal(0))


if __name__ == '__main__':
    config = json.loads((FOLDER / 'accounts.json').read_text(encoding='utf-8-sig'))
    account = config['accounts'][int(sys.argv[1])]
    print(format(account_spend(config, account['name']), 'f'))
