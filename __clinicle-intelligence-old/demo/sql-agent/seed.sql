-- Demo clinic database for the Sigma SQL agent. Every row is synthetic: no real patients.
-- Run as the database owner. Re-running drops and recreates the schema.
-- The agent connects as clinic_readonly; that role's password is set by setup.sh, not here.

DROP SCHEMA IF EXISTS clinic CASCADE;
CREATE SCHEMA clinic;
SET search_path = clinic;
SELECT setseed(0.42);

CREATE TABLE clinics (
  id serial PRIMARY KEY,
  name text NOT NULL,
  city text NOT NULL,
  opened_on date NOT NULL
);
INSERT INTO clinics (name, city, opened_on) VALUES
  ('Amman Central Clinic', 'Amman', '2019-03-01'),
  ('Irbid North Clinic', 'Irbid', '2020-09-15'),
  ('Zarqa Family Clinic', 'Zarqa', '2021-05-10'),
  ('Aqaba Coastal Clinic', 'Aqaba', '2023-01-20');

CREATE TABLE departments (
  id serial PRIMARY KEY,
  name text NOT NULL,
  base_fee_jod numeric(8,2) NOT NULL
);
INSERT INTO departments (name, base_fee_jod) VALUES
  ('General Practice', 25), ('Pediatrics', 30), ('Cardiology', 60),
  ('Dermatology', 45), ('Orthopedics', 55), ('Dentistry', 40);

CREATE TABLE doctors (
  id serial PRIMARY KEY,
  full_name text NOT NULL,
  department_id int NOT NULL REFERENCES departments(id),
  clinic_id int NOT NULL REFERENCES clinics(id),
  hired_on date NOT NULL
);
INSERT INTO doctors (full_name, department_id, clinic_id, hired_on)
SELECT 'Dr. ' || first || ' ' || last, dept, clinic, date '2019-01-01' + (random() * 1800)::int
FROM (VALUES
  ('Lina','Haddad',1,1),('Omar','Khalil',3,1),('Sara','Nasser',2,1),('Yousef','Saleh',4,1),('Rana','Odeh',6,1),
  ('Tariq','Mansour',1,2),('Dana','Qasem',2,2),('Hani','Jaber',5,2),('Maya','Fayez',3,2),
  ('Kareem','Azzam',1,3),('Nour','Hijazi',6,3),('Faris','Daher',4,3),('Laila','Sabri',2,3),
  ('Sami','Rashid',1,4),('Huda','Barakat',5,4),('Ziad','Toubasi',6,4)
) AS d(first, last, dept, clinic);

CREATE TABLE patients (
  id serial PRIMARY KEY,
  patient_code text NOT NULL UNIQUE,
  gender text NOT NULL CHECK (gender IN ('F','M')),
  birth_year int NOT NULL,
  city text NOT NULL,
  insurance_provider text,
  registered_on date NOT NULL
);
INSERT INTO patients (patient_code, gender, birth_year, city, insurance_provider, registered_on)
SELECT 'P' || lpad(g::text, 5, '0'),
       CASE WHEN random() < 0.52 THEN 'F' ELSE 'M' END,
       1945 + (random() * 75)::int,
       (ARRAY['Amman','Amman','Amman','Irbid','Irbid','Zarqa','Zarqa','Aqaba','Salt','Madaba'])[1 + (random() * 9)::int],
       (ARRAY['NatHealth','GulfCare','MedPlus',NULL,NULL])[1 + (random() * 4)::int],
       date '2022-01-01' + (random() * 1000)::int
FROM generate_series(1, 1200) g;

CREATE TABLE appointments (
  id serial PRIMARY KEY,
  patient_id int NOT NULL REFERENCES patients(id),
  doctor_id int NOT NULL REFERENCES doctors(id),
  clinic_id int NOT NULL REFERENCES clinics(id),
  scheduled_at timestamp NOT NULL,
  visit_type text NOT NULL CHECK (visit_type IN ('new','follow_up','telehealth')),
  status text NOT NULL CHECK (status IN ('completed','no_show','cancelled')),
  wait_minutes int
);
INSERT INTO appointments (patient_id, doctor_id, clinic_id, scheduled_at, visit_type, status, wait_minutes)
SELECT p, d.id, d.clinic_id, ts,
       (ARRAY['new','follow_up','follow_up','telehealth'])[1 + (random() * 3)::int],
       s,
       CASE WHEN s = 'completed' THEN 5 + (random() * 40)::int + CASE WHEN d.clinic_id = 1 THEN 10 ELSE 0 END END
FROM (
  SELECT 1 + (random() * 1199)::int AS p,
         1 + (random() * 15)::int AS doc,
         timestamp '2025-12-01 08:00' + (random() * 350)::int * interval '1 day' + (random() * 9)::int * interval '1 hour' AS ts,
         CASE WHEN r < 0.80 THEN 'completed' WHEN r < 0.91 THEN 'no_show' ELSE 'cancelled' END AS s
  FROM (SELECT random() AS r FROM generate_series(1, 6000)) x
) a
JOIN doctors d ON d.id = a.doc;

CREATE TABLE invoices (
  id serial PRIMARY KEY,
  appointment_id int NOT NULL UNIQUE REFERENCES appointments(id),
  amount_jod numeric(8,2) NOT NULL,
  paid boolean NOT NULL,
  issued_on date NOT NULL
);
INSERT INTO invoices (appointment_id, amount_jod, paid, issued_on)
SELECT a.id,
       round((dep.base_fee_jod * (CASE a.visit_type WHEN 'new' THEN 1.3 WHEN 'telehealth' THEN 0.7 ELSE 1 END) * (0.9 + random() * 0.3))::numeric, 2),
       random() < 0.88,
       a.scheduled_at::date
FROM appointments a
JOIN doctors doc ON doc.id = a.doctor_id
JOIN departments dep ON dep.id = doc.department_id
WHERE a.status = 'completed';

-- Read-only role for the agent: it can SELECT from the clinic schema and nothing else.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'clinic_readonly') THEN
    CREATE ROLE clinic_readonly LOGIN;
  END IF;
END $$;
GRANT CONNECT ON DATABASE clinic_demo TO clinic_readonly;
GRANT USAGE ON SCHEMA clinic TO clinic_readonly;
GRANT SELECT ON ALL TABLES IN SCHEMA clinic TO clinic_readonly;
ALTER ROLE clinic_readonly SET default_transaction_read_only = on;
