-- Machine data: Schirmer, KMW Svejser (weld) and KMW Buffer (docs/machine-data.md).
--
-- raw.*  mirrors what OptiCloud holds: the gateways' lists and the machines'
--        state periods, stops, hourly counters and order runs.
-- core.machine_events is filled from raw.* by lib/derive (rebuildable).
-- config.stations gets one row per machine; the sync reads which OptiCloud
-- machines to pull from the rows of kind machine/buffer.

-- ---------------------------------------------------------------------------
-- raw.* lists (External API rows written by the gateways). Times are UTC.
-- ---------------------------------------------------------------------------

-- List VentisolSchirmerParts: one row per labelled part (apps/schirmer-gateway/HANDOVER.md).
create table raw.schirmer_parts (
  part_id          text primary key,
  barcode          text,
  element_barcode  text,
  order_no         integer,
  commission       text,
  lot              text,
  batch            text,
  bar_no           integer,
  part_no          integer,
  length_mm        numeric,
  label_time       timestamptz,
  machine_id       text,
  row_id           text,
  created_date     timestamptz,
  synced_at        timestamptz not null default now()
);
create index schirmer_parts_order_idx on raw.schirmer_parts (order_no, label_time);
create index schirmer_parts_time_idx on raw.schirmer_parts (label_time);
create index schirmer_parts_element_idx on raw.schirmer_parts (element_barcode);
alter table raw.schirmer_parts enable row level security;
-- Service only: no policy, no grant.

-- List VentisolKmwFrames: one row per frame through the KMW welder (and corner cleaner).
create table raw.kmw_frames (
  frame_key          text primary key,
  result             text,
  welded             boolean,
  scan_id            text,
  element_barcode    text,
  element_id         text,
  order_no           integer,
  order_pos          integer,
  function           text,
  height_mm          numeric,
  width_mm           numeric,
  weld_start         timestamptz,
  weld_end           timestamptz,
  heat_sec           numeric,
  press_sec          numeric,
  left_welder        timestamptz,
  wait_sec           numeric,
  buffer_infeed      timestamptz,
  cleaner_sec        numeric,
  total_sec          numeric,
  note               text,
  machine_id         text,
  status             text,
  location           text,
  buffer_compartment integer,
  buffer_position    integer,
  entered_buffer     timestamptz,
  station            integer,
  row_id             text,
  created_date       timestamptz,
  synced_at          timestamptz not null default now()
);
create index kmw_frames_order_idx on raw.kmw_frames (order_no, weld_start);
create index kmw_frames_time_idx on raw.kmw_frames (left_welder);
create index kmw_frames_element_idx on raw.kmw_frames (element_barcode);
alter table raw.kmw_frames enable row level security;
-- Service only: no policy, no grant.

-- List VentisolKmwParts: one row per physical part on the buffer line.
create table raw.kmw_parts (
  part_key          text primary key,
  scan_id           text,
  element_barcode   text,
  element_id        text,
  order_no          integer,
  order_pos         integer,
  function          text,
  part_type         text,
  height_mm         numeric,
  width_mm          numeric,
  status            text,
  location          text,
  first_seen        timestamptz,
  entered_buffer    timestamptz,
  element_complete  timestamptz,
  left_buffer       timestamptz,
  arrived_station   timestamptz,
  station           integer,
  left_line         timestamptz,
  buffer_minutes    numeric,
  path              text,
  machine_id        text,
  row_id            text,
  created_date      timestamptz,
  synced_at         timestamptz not null default now()
);
create index kmw_parts_order_idx on raw.kmw_parts (order_no, entered_buffer);
create index kmw_parts_time_idx on raw.kmw_parts (first_seen);
create index kmw_parts_element_idx on raw.kmw_parts (element_barcode);
alter table raw.kmw_parts enable row level security;
-- Service only: no policy, no grant.

-- List VentisolKmwBuffer: one row per 5 minutes (the list's key Time, a US-format UTC string, parsed).
create table raw.kmw_buffer (
  slot_time           timestamptz primary key,
  percent_occupied    numeric,
  free_compartments   integer,
  parts               integer,
  elements            integer,
  orders              integer,
  oldest_part_minutes numeric,
  oldest_order_no     integer,
  parts_over_4h       integer,
  parts_over_24h      integer,
  machine_id          text,
  row_id              text,
  created_date        timestamptz,
  synced_at           timestamptz not null default now()
);
alter table raw.kmw_buffer enable row level security;
-- Service only: no policy, no grant.

-- ---------------------------------------------------------------------------
-- raw.* machine data read from the OptiCloud API. OptiCloud gives factory
-- local times without offset; the sync stores them as real instants.
-- ---------------------------------------------------------------------------

-- Running / stopped periods (DataExport/GetEventExport, or the shift timeline
-- where the export returns nothing). end_at null: still open.
create table raw.machine_states (
  machine_id       text not null,
  start_at         timestamptz not null,
  end_at           timestamptz,
  state            text not null check (state in ('running', 'stopped')),
  event_id         text,
  shift_name       text,
  duration_seconds integer,
  source           text not null check (source in ('event_export', 'timeline')),
  synced_at        timestamptz not null default now(),
  primary key (machine_id, start_at)
);
create index machine_states_time_idx on raw.machine_states (machine_id, end_at);
alter table raw.machine_states enable row level security;
-- Service only: no policy, no grant.

-- Registered stops with reasons (Report/GetRegisterStops).
create table raw.machine_stops (
  stop_id            text primary key,           -- wasteTimeEventId
  machine_id         text not null,
  start_at           timestamptz not null,
  end_at             timestamptz,
  reason             text,                       -- the stop reason; 'Ikke registreret' when none was given
  configuration_name text,
  category_name      text,
  is_planned         boolean,
  shift_name         text,
  duration_seconds   integer,
  tags               jsonb,
  synced_at          timestamptz not null default now()
);
create index machine_stops_machine_time_idx on raw.machine_stops (machine_id, start_at);
alter table raw.machine_stops enable row level security;
-- Service only: no policy, no grant.

-- Part counters per hour (Report/ExternalExportUnitCounterPerHour).
create table raw.machine_counter_hours (
  machine_id  text not null,
  counter     text not null,                     -- internal name, lower case: snit, lot, welds, ind, ...
  hour_start  timestamptz not null,
  produced    integer not null,
  rejected    integer not null default 0,
  synced_at   timestamptz not null default now(),
  primary key (machine_id, counter, hour_start)
);
alter table raw.machine_counter_hours enable row level security;
-- Service only: no policy, no grant.

-- Order runs on a machine (Report/ExternalExportUnitInformation). On Schirmer
-- the order is the lot. Default (hidden) orders are not stored.
create table raw.machine_runs (
  run_key        text primary key,               -- machine_id || ':' || partInformationId || ':' || shiftId || ':' || timeStart
  machine_id     text not null,
  order_number   text not null,
  start_at       timestamptz not null,
  end_at         timestamptz,
  counters       jsonb not null default '[]'::jsonb,  -- [{name, produced, rejected}]
  synced_at      timestamptz not null default now()
);
create index machine_runs_machine_time_idx on raw.machine_runs (machine_id, start_at);
create index machine_runs_order_idx on raw.machine_runs (order_number);
alter table raw.machine_runs enable row level security;
-- Service only: no policy, no grant.

-- ---------------------------------------------------------------------------
-- core.machine_events: the kinds written (docs/machine-data.md §3).
-- ---------------------------------------------------------------------------

alter table core.machine_events
  add constraint machine_events_machine_check
    check (machine in ('schirmer', 'kmw_welding', 'kmw_corner_cleaning', 'buffer')),
  add constraint machine_events_type_check
    check (event_type in ('part', 'run', 'running', 'stopped', 'stop', 'fill_level', 'counter_hour'));

-- ---------------------------------------------------------------------------
-- config.stations: the machines (station numbers 901+ stay clear of the scan stations).
-- ---------------------------------------------------------------------------

insert into config.stations (station_no, name, kind, opticloud_machine_id, sort_order, active) values
  (901, 'Schirmer',     'machine', 'ef5f0f3c-baa6-45ec-aa00-08d85ecb2d4c', -30, true),
  (902, 'KMW Svejser',  'machine', '29ae359e-43bc-4ede-357d-08df4f7b5cd8', -20, true),
  (904, 'KMW Buffer',   'buffer',  '14fb9a26-5ef7-4c73-12ad-08df4f8d3d27', -10, true)
on conflict (station_no) do nothing;
