# NOTICE

emote-chat is released under the MIT License (see [LICENSE](LICENSE)).
It builds on the following third-party software and data, whose licenses
and attribution requirements apply to redistributions of this project.

## Software

### pocket-tts (Kyutai)

Text-to-speech engine, installed as a Python dependency.
License: MIT. Copyright Kyutai.
<https://huggingface.co/kyutai/pocket-tts>

Note: the gated voice-cloning model used to build custom voice states has
its own access terms on Hugging Face, and pocket-tts's README prohibits
cloning a voice without the speaker's consent. Neither the cloning model
nor any cloned states are distributed with this repository.

### Moonshine / MoonshineJS (Moonshine AI / Useful Sensors, Inc.)

In-browser speech-to-text, vendored at `web/lib/moonshine/`.
Its license file (`web/lib/moonshine/LICENSE`) is dual:

- The MoonshineJS code and the **English-language** speech-to-text model are
  released under the **MIT License** (Copyright (c) 2025 Useful Sensors, Inc.).
- The **Spanish-language** model is released under the separate
  **Moonshine AI Community License** (free for research, non-commercial use,
  and commercial use under US $1M annual revenue; registration and
  "Powered by Moonshine AI" attribution required for commercial use).

emote-chat uses only the English model (Moonshine Tiny), so the MIT terms
apply to what this repository vendors and uses. If you add the Spanish model,
the Community License terms apply — see the full text in
`web/lib/moonshine/LICENSE`.

### emotion2vec

Speech-emotion representation model (`iic/emotion2vec_plus_*`).
License: MIT.
<https://github.com/ddlBoJack/emotion2vec>

The model weights are downloaded from the model hub on first run and are not
distributed with this repository.

### FunASR

Inference runtime used to run emotion2vec, installed as a Python dependency.
License: MIT. Copyright Alibaba Group / DAMO Academy Speech Lab.
<https://github.com/modelscope/FunASR>

## Voice data

Voice states are built locally from clips in
[kyutai/tts-voices](https://huggingface.co/kyutai/tts-voices); each voice
inherits the license of its source dataset (full per-voice table in the
README's "Voice licensing" section).

### CSTR VCTK Corpus — CC BY 4.0

This project uses voice data from the CSTR VCTK Corpus, CC BY 4.0.
(Catalog voices `jane`, `anna`, `azelma`, `charles`, `eponine`, `eve`,
`fantine`, `george`, `mary`, `michael`, `paul`, `vera`.)

### Alba MacKenna — CC BY 4.0

The `alba` catalog voice uses voice data recorded by Alba MacKenna,
licensed CC BY 4.0.

### CC0 voices

The `javert`, `marius`, `bill_boerst`, `caro_davy`, `peter_yearsley`,
`stuart_bell`, `estelle`, `giovanni`, and `lola` catalog voices derive from
CC0 sources (voice donations, LibriVox / Voice-Zero, Kyutai's own recording,
and Mozilla Common Voice).

### Expresso and EARS — CC BY-NC 4.0, NOT distributed

The Expresso dataset (source of the same-speaker emotion bank and the
`cosette` voice) and the EARS dataset (source of `jean`) are licensed
**CC BY-NC 4.0 — non-commercial use only**. Voice states derived from them
are **not distributed** with this repository: they are gitignored build
artifacts that each user must rebuild locally
(`scripts/build_voice_bank.py --expresso`), and they must not be
redistributed or used commercially.
