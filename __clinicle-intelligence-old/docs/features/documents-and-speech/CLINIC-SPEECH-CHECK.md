# Clinic speech check

The published dialect error rates (WER: MSA 6, Saudi 19, Jordanian 29, Egyptian 39, Gulf 49) come from the model's tests. Nobody has measured medical dictation in our own clinic. This kit does that with about 50 short clips and one script.

## 1. Record the clips
- About 50 clips, 5 to 20 seconds each, in the languages and accents staff really use (a rough split: half Arabic, half English, or whatever the clinic uses).
- Use **scripted, made-up cases** only. Write the sentences first, then read them. Never use a real patient's name, number, date of birth or notes, and never record a real consultation.
- Make them realistic: a history ("fifty-two year old male, chest pain for two days"), a plan with a dose ("amoxicillin five hundred milligrams three times a day for seven days"), numbers, drug names, short orders. Include a few the speaker finds hard.
- Different staff, quiet and normal-noise rooms, the usual microphone.
- Save each as a **16 kHz, mono, 16-bit WAV** (`ffmpeg -i in.m4a -ar 16000 -ac 1 -sample_fmt s16 clip01.wav`). Put all of them in one folder. Keep this folder off shared drives and delete it when done: the audio is staff voice.

## 2. Write the references
In the same folder, a file `references.tsv`, one line per clip, separated by tabs:

    clip01.wav<TAB>Fifty-two year old male with chest pain for two days<TAB>en
    clip02.wav<TAB>المريض يشكو من ألم في الصدر منذ يومين<TAB>ar

- Column 1: the file name. Column 2: what was **said**, word for word, as you would want it typed. Column 3 (optional): `ar` or `en`; when left out it is `ar` if the reference has Arabic letters, else `en`.
- Write numbers the way you want them to count; digits and Arabic-Indic digits are treated the same, but "5" and "five" are different words.
- Lines starting with `#` and empty lines are ignored.

## 3. Run it
From `be/app`, through the app, using a signed-in session (a file holding the browser's `Cookie` header value; the script sends the app's own address as `Origin`, as the browser does). This measures what staff get: the clinic's speech settings, the data-protection check and the audit row, as for any clip:

    uv run python scripts/speech_check.py ~/clips --app http://127.0.0.1:3000 --cookie-file ~/session.cookie --out ~/clips-result.tsv

or straight to the speech service (the token is the service's `OMB_SPEECH_TOKEN`, in a file so it does not show in the shell history; `--engine-url` is the STT engine the service forwards to, Settings' engine address; `--model` defaults to `cohere-transcribe-arabic`; an engine key, if any, is read from `OMB_STT_KEY`). This uses the service's built-in defaults rather than the clinic's tuning, and skips the app's data-protection check and audit row:

    uv run python scripts/speech_check.py ~/clips --url http://127.0.0.1:8899 --token-file ~/speech.token --engine-url http://127.0.0.1:8000

Clips go **one at a time**; nothing else is sent. Results are printed and are written only to the file given by `--out`. The script never logs audio or transcripts. Do not point it at a live service during clinic hours.

## 4. Read the numbers
- **WER** (word error rate): word changes (wrong, missing, extra) divided by the words in the reference. 0.10 means about one word in ten is wrong. **CER** is the same by character; it is gentler on a near-miss word and more telling for Arabic.
- Both texts are first normalised the way the model's own evaluation does: case, punctuation, Arabic diacritics and letter variants (أ إ آ → ا, ى → ي, ة → ه) and digits are ignored. So the numbers compare with the published ones, but a missing comma or diacritic costs nothing.
- The lines at the end are per language and a total. Language totals add up edits over all words, so long clips count more than short ones.
- A clip marked `FAILED` could not be transcribed (network, service error, or a bad file); it is left out of the rates and counted in the "failed" figure. The script then exits with 1.
- Roughly: under 0.10 is good for drafting; 0.10 to 0.25 needs the clinician to read every line; above that, dictation is a convenience, not a time saver. Look at the worst clips in the `--out` file, then listen to them: drug names, numbers and a particular speaker are the usual causes.
- With 50 short clips the figures are an estimate, not a benchmark. Compare like with like (same clips, before and after a change).
