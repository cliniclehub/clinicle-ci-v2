-- Demo clinic database on SQL Server for the Sigma SQL agent. Every row is synthetic: no real patients.
-- Run as sa. Re-running drops and recreates the database. The reader login's password is set by setup-sqlserver.sh.
-- Agents read the reporting views only (the curated layer); the tables stay out of the reader's reach.
SET NOCOUNT ON;
USE master;
IF DB_ID('ClinicDemo') IS NOT NULL BEGIN ALTER DATABASE ClinicDemo SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE ClinicDemo; END;
CREATE DATABASE ClinicDemo;
GO
USE ClinicDemo;
GO
CREATE TABLE dbo.clinics (id int IDENTITY PRIMARY KEY, name nvarchar(80) NOT NULL, city nvarchar(40) NOT NULL, opened_on date NOT NULL);
INSERT dbo.clinics (name, city, opened_on) VALUES
  (N'Amman Central Clinic', N'Amman', '2019-03-01'), (N'Irbid North Clinic', N'Irbid', '2020-09-15'),
  (N'Zarqa Family Clinic', N'Zarqa', '2021-05-10'), (N'Aqaba Coastal Clinic', N'Aqaba', '2023-01-20');

CREATE TABLE dbo.departments (id int IDENTITY PRIMARY KEY, name nvarchar(40) NOT NULL, base_fee_jod decimal(8,2) NOT NULL);
INSERT dbo.departments (name, base_fee_jod) VALUES
  (N'General Practice', 25), (N'Pediatrics', 30), (N'Cardiology', 60), (N'Dermatology', 45), (N'Orthopedics', 55), (N'Dentistry', 40);

CREATE TABLE dbo.doctors (id int IDENTITY PRIMARY KEY, full_name nvarchar(80) NOT NULL, department_id int NOT NULL REFERENCES dbo.departments(id), clinic_id int NOT NULL REFERENCES dbo.clinics(id));
INSERT dbo.doctors (full_name, department_id, clinic_id) VALUES
  (N'Dr. Lina Haddad',1,1),(N'Dr. Omar Khalil',3,1),(N'Dr. Sara Nasser',2,1),(N'Dr. Yousef Saleh',4,1),(N'Dr. Rana Odeh',6,1),
  (N'Dr. Tariq Mansour',1,2),(N'Dr. Dana Qasem',2,2),(N'Dr. Hani Jaber',5,2),(N'Dr. Maya Fayez',3,2),
  (N'Dr. Kareem Azzam',1,3),(N'Dr. Nour Hijazi',6,3),(N'Dr. Faris Daher',4,3),(N'Dr. Laila Sabri',2,3),
  (N'Dr. Sami Rashid',1,4),(N'Dr. Huda Barakat',5,4),(N'Dr. Ziad Toubasi',6,4);

-- A fixed pseudo-random stream, so every run builds the same rows: r(n, salt) is in [0, 1). It hashes with SHA-256:
-- CHECKSUM of a number is close to linear in it, which tied a visit's date to its status (whole months of no-shows).
CREATE TABLE dbo.numbers (n int PRIMARY KEY);
WITH t AS (SELECT 1 AS n UNION ALL SELECT n + 1 FROM t WHERE n < 6000) INSERT dbo.numbers SELECT n FROM t OPTION (MAXRECURSION 6000);
GO
CREATE FUNCTION dbo.r(@n int, @salt int) RETURNS float WITH SCHEMABINDING AS
BEGIN RETURN (CAST(SUBSTRING(HASHBYTES('SHA2_256', CONCAT(@n, ':', @salt)), 1, 6) AS bigint) % 1000000) / 1000000.0; END;
GO
CREATE TABLE dbo.patients (id int IDENTITY PRIMARY KEY, patient_code char(6) NOT NULL UNIQUE, gender char(1) NOT NULL, birth_year int NOT NULL,
  city nvarchar(40) NOT NULL, insurance_provider nvarchar(40) NULL, registered_on date NOT NULL);
INSERT dbo.patients (patient_code, gender, birth_year, city, insurance_provider, registered_on)
SELECT 'P' + RIGHT('00000' + CAST(n AS varchar(5)), 5),
  CASE WHEN dbo.r(n, 1) < 0.52 THEN 'F' ELSE 'M' END,
  1945 + CAST(dbo.r(n, 2) * 75 AS int),
  CHOOSE(1 + CAST(dbo.r(n, 3) * 10 AS int), N'Amman', N'Amman', N'Amman', N'Irbid', N'Irbid', N'Zarqa', N'Zarqa', N'Aqaba', N'Salt', N'Madaba'),
  CHOOSE(1 + CAST(dbo.r(n, 4) * 5 AS int), N'NatHealth', N'GulfCare', N'MedPlus', NULL, NULL),
  DATEADD(day, CAST(dbo.r(n, 5) * 1000 AS int), '2022-01-01')
FROM dbo.numbers WHERE n <= 1200;

CREATE TABLE dbo.appointments (id int IDENTITY PRIMARY KEY, patient_id int NOT NULL REFERENCES dbo.patients(id), doctor_id int NOT NULL REFERENCES dbo.doctors(id),
  clinic_id int NOT NULL REFERENCES dbo.clinics(id), scheduled_at datetime2(0) NOT NULL, visit_type varchar(12) NOT NULL, status varchar(10) NOT NULL, wait_minutes int NULL);
INSERT dbo.appointments (patient_id, doctor_id, clinic_id, scheduled_at, visit_type, status, wait_minutes)
SELECT 1 + CAST(dbo.r(x.n, 11) * 1200 AS int), d.id, d.clinic_id,
  DATEADD(hour, CAST(dbo.r(x.n, 13) * 9 AS int), DATEADD(day, CAST(dbo.r(x.n, 12) * 350 AS int), CAST('2025-12-01T08:00:00' AS datetime2(0)))),
  CHOOSE(1 + CAST(dbo.r(x.n, 14) * 4 AS int), 'new', 'follow_up', 'follow_up', 'telehealth'),
  x.status,
  CASE WHEN x.status = 'completed' THEN 5 + CAST(dbo.r(x.n, 15) * 40 AS int) + CASE WHEN d.clinic_id = 1 THEN 10 ELSE 0 END END
FROM (SELECT n, 1 + CAST(dbo.r(n, 10) * 16 AS int) AS doctor,
        CASE WHEN dbo.r(n, 16) < 0.80 THEN 'completed' WHEN dbo.r(n, 16) < 0.91 THEN 'no_show' ELSE 'cancelled' END AS status
      FROM dbo.numbers) x
JOIN dbo.doctors d ON d.id = x.doctor;

CREATE TABLE dbo.invoices (id int IDENTITY PRIMARY KEY, appointment_id int NOT NULL UNIQUE REFERENCES dbo.appointments(id),
  amount_jod decimal(8,2) NOT NULL, paid bit NOT NULL, issued_on date NOT NULL);
INSERT dbo.invoices (appointment_id, amount_jod, paid, issued_on)
SELECT a.id,
  CAST(dep.base_fee_jod * CASE a.visit_type WHEN 'new' THEN 1.3 WHEN 'telehealth' THEN 0.7 ELSE 1 END * (0.9 + dbo.r(a.id, 21) * 0.3) AS decimal(8,2)),
  CASE WHEN dbo.r(a.id, 22) < 0.88 THEN 1 ELSE 0 END,
  CAST(a.scheduled_at AS date)
FROM dbo.appointments a JOIN dbo.doctors doc ON doc.id = a.doctor_id JOIN dbo.departments dep ON dep.id = doc.department_id
WHERE a.status = 'completed';
GO
-- The curated layer agents read.
CREATE VIEW dbo.ci_clinics AS SELECT id AS clinic_id, name AS clinic, city, opened_on FROM dbo.clinics;
GO
CREATE VIEW dbo.ci_doctors AS
  SELECT d.id AS doctor_id, d.full_name AS doctor, dep.name AS department, c.name AS clinic
  FROM dbo.doctors d JOIN dbo.departments dep ON dep.id = d.department_id JOIN dbo.clinics c ON c.id = d.clinic_id;
GO
CREATE VIEW dbo.ci_patients AS SELECT id AS patient_id, patient_code, gender, birth_year, city, insurance_provider, registered_on FROM dbo.patients;
GO
CREATE VIEW dbo.ci_visits AS
  SELECT a.id AS visit_id, a.patient_id, a.scheduled_at, CAST(a.scheduled_at AS date) AS visit_date, a.visit_type, a.status, a.wait_minutes,
         c.name AS clinic, c.city AS clinic_city, d.full_name AS doctor, dep.name AS department,
         i.amount_jod, i.paid
  FROM dbo.appointments a
  JOIN dbo.clinics c ON c.id = a.clinic_id
  JOIN dbo.doctors d ON d.id = a.doctor_id
  JOIN dbo.departments dep ON dep.id = d.department_id
  LEFT JOIN dbo.invoices i ON i.appointment_id = a.id;
GO
-- A read-only user that sees the views only.
CREATE USER clinic_reader FOR LOGIN clinic_reader;
GRANT SELECT ON dbo.ci_clinics TO clinic_reader;
GRANT SELECT ON dbo.ci_doctors TO clinic_reader;
GRANT SELECT ON dbo.ci_patients TO clinic_reader;
GRANT SELECT ON dbo.ci_visits TO clinic_reader;
GO
