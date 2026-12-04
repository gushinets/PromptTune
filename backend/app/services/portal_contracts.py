"""JSON decoding shared by Portal protocol boundaries."""

import json


def decode_contract_json(raw: bytes | bytearray) -> object:
    def unique_object(pairs):
        result = {}
        for key, value in pairs:
            if key in result:
                raise ValueError("Duplicate JSON member")
            result[key] = value
        return result

    return json.loads(raw, object_pairs_hook=unique_object)
