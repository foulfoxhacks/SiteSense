CREATE TABLE "plugin_enable_requests" (
	"name" text PRIMARY KEY NOT NULL,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"requested_by" text NOT NULL
);
;
