# Demo script: suggested questions

For the demo workspace ([demo-workspace.md](demo-workspace.md)). Every number below comes from the AllureClinicalDemo
database or the synthetic documents, so you can check the bots' answers live. Ask **one thing per message**: the local
models answer the first part of a two-part question and often stop there.

## Before you start (2 minutes)

1. `pnpm demo start`, then open http://127.0.0.1:5299.
2. Sign in as the owner (**Password**, email `owner@example.test`, password in `~/.clinicle-demo/DEMO-ACCOUNTS.txt`). On the first
   sign-in, choose **Create Chief of Staff** when it is introduced.
3. Warm the model: send any message once, so the first answer on stage is not the slow one.

## 1. The orchestra: Allure HQ

Open the **Allure HQ** group chat. It holds the Chief of Staff and all eight specialists, one per area.

- **With the Chief on Claude** (`pnpm demo chief claude`, once Claude is signed in and within its usage limit), talk to
  the Chief only. It hands each request to the right specialist and their answers come back into the room.
- **Fully local** (the default), the Chief greets and coordinates, and you bring in a specialist by typing `@` and its
  name (for example `@Finance Analyst`). That specialist loads the database and answers in the room.

**Verified questions.** Each was asked live against AllureClinicalDemo and answered correctly. Ask a specialist in its own
chat, or with `@` in Allure HQ. With the Chief on Claude, ask the Chief the same thing without the `@`.

| Ask (to) | Expected answer | From view |
|---|---|---|
| How many appointments do we have by status? (`@Appointments Desk`) | One each: Booked, Completed, Cancelled, No-show, Converted | ci_appointments |
| What is our net revenue by branch? (`@Finance Analyst`) | Jeddah 1,200.00 · Riyadh 722.50 · Makkah 510.00 · Dammam 340.00 · Khobar 225.00 SAR | ci_patient_billing |
| How much VAT did we bill in total across all branches? (`@Finance Analyst`) | 449.63 SAR | ci_patient_billing |
| Which stock items are below their reorder level? (`@Inventory Manager`) | All five: Hyaluronic filler 1/10, Laser cooling gel 2/20, Disposable tips 3/25, Medical gloves 5/50, Skin cleanser 1/15 | ci_stock_on_hand + ci_items |
| What is our average patient feedback score? (`@Patient Experience`) | 7.8 out of 10 | ci_patient_feedback |
| Which treatment plans are still active? (`@Treatment Coordinator`) | Two: Laser Hair Reduction (0 of 3, next 17 Nov 2026) and Facial Treatment (3 of 8, next 15 Oct 2026) | ci_treatment_plans |
| What do we charge for a no-show? (`@Clinic Policies`) | 150 SAR | policy |

**Good follow-ups** (same data; these were not checked one by one):
- `@Inventory Manager` Which of those items have already expired? (all five, expiry Sep–Oct 2026)
- `@Appointments Desk` Which booking channel brought the no-show? (In clinic, Khobar, Facial Treatment)
- `@Patient Experience` Which channel gave the lowest score? (WhatsApp has the lowest single score, 5)
- `@Finance Analyst` Which branch had the highest net revenue? (Jeddah, 1,200 SAR)

**For the Chief on Claude** (one message, several specialists): "Give me a morning briefing: appointments by status,
items to reorder, and our average feedback score." The Chief hands each part to its specialist and combines the
answers, naming who answered what.

Tips on stage: one question per message, and wait for the bot's status to clear before the next. If a bot asks for a file
path, reply "load sqlserver://allure sheet dbo.ci_<view>" and it continues.

## 2. Policies with source quotes (Knowledge Base)

Open **Clinic Policies → Library → Knowledge Base → Ask**. Answers quote the document they came from, and a question the
documents do not cover is refused instead of guessed.

| Ask | Expected |
|---|---|
| What is the fee for a no-show? | 150 SAR, quoted from allure-booking-and-cancellation.md |
| How long before the first laser session is the patch test done? | At least 48 hours, from laser-safety-and-consent.md |
| What should a patient avoid after Botulinum Treatment? | Lying down for 4 hours, massage; exercise, sauna and alcohol for 24 hours |
| What time does the Dammam branch close on Friday? | Closed on Friday, from branch-hours.csv |
| What is the staff parking policy? | Refused: not in the documents |

On the local 7B model, the answer check sometimes refuses an answer it cannot match word for word to the document: ask
again, or phrase the question like the document does.

**Upload live:** in the same Knowledge Base, choose **Choose files** and add any `.md`, `.txt` or `.csv` (a PDF is
refused, and the screen says why), then ask about it.

**In chat:** ask **Clinic Policies** in its own chat, for example "What do we charge for a no-show?". Your message is put
to its Knowledge Base before the bot answers, so a **Sources** row appears above the reply even on the local model (the
bot also has the `knowledge_base` tool for follow-up questions during its turn): "150 SAR", citing
`allure-booking-and-cancellation.md`; with the CDC guide uploaded, "How long can we keep using an opened multi-dose vial?"
gets "within 28 days", citing `cdc-outpatient-infection-prevention-guide.pdf, page 33`. The chat shows the quote with the
citation; choose it to open the passage with the sentence marked, or the PDF on that page with it boxed, as Ask does. A Chief of Staff on the
local model can hand the question over and gets the cited answer back; on Claude it is refused by the default
data-protection policy ([data-protection.md](data-protection.md#an-agents-own-knowledge-base-in-chat)), so ask the
specialist directly.

## 3. Online libraries: public data in, Excel out

Ask the **Research Librarian** (in its own chat, or `@Research Librarian` in Allure HQ):

1. Ask: "Load https://ourworldindata.org/grapher/healthcare-expenditure-per-capita.csv as health_spending." The Librarian
   downloads the public dataset (Our World in Data, CC BY) into its Data tab. About 143 KB, a few seconds.
2. Open its **Data** tab (the monitor icon, top right) and paste into the SQL editor:

   ```sql
   SELECT Entity, Year, round(#4, 1) AS spending_per_person
   FROM health_spending
   WHERE Entity IN ('Saudi Arabia', 'United Arab Emirates', 'Jordan', 'United Kingdom')
   QUALIFY row_number() OVER (PARTITION BY Entity ORDER BY Year DESC) = 1
   ```

   `#4` is the value column, whose name is long. The result shows the latest health spending per person for each country.

The same works for `physicians-per-1000-people.csv`, `life-expectancy.csv` and `share-of-adults-defined-as-obese.csv`.
The local model downloads and loads reliably, but writing this query itself is hit and miss, so paste it. With a stronger
engine you can simply ask.

Then **download**: in the Librarian's **Data** tab (the monitor icon, top right), choose **Export → CSV**. The file lands
in `~/Downloads`. **Excel** works too, but the first Excel export downloads a DuckDB extension once, so needs internet.

## 4. Who sees what (roles)

Sign in as a person in a private window (**Email**, type the address, **Send code**; the code appears in the demo terminal
and in `~/.clinicle-demo/SIGN-IN-CODES.txt`).

| Person | Show |
|---|---|
| dana.director@example.test (admin) | Settings → People: the accounts, and every department with its people and heads |
| rania.frontdesk@example.test (heads Front Desk) | Settings → People: only Front Desk; she adds or removes Maya, but cannot change its heads |
| lina.nurse@example.test (staff) | No People page at all; she chats with Clinical's bots and General's, and sees no other department's |
| Owner | Team map: five departments, the Chief in charge of all of them |

## If something goes wrong

- A bot says it cannot find the database or asks for a file path: ask again naming the view, for example
  "load sqlserver://allure sheet dbo.ci_appointments and count appointments by status".
- No answer for a long time: the local model is busy; wait for the bot's status to clear before the next question.
- `pnpm demo sync` puts every bot's instructions back, and `pnpm demo reset` then `pnpm demo setup` starts over.
