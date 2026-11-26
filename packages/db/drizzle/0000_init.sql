CREATE TYPE "public"."carry_status" AS ENUM('new', 'unchanged', 'changed');--> statement-breakpoint
CREATE TYPE "public"."extraction_status" AS ENUM('queued', 'extracting', 'extracted', 'failed', 'superseded');--> statement-breakpoint
CREATE TYPE "public"."field_type" AS ENUM('string', 'date', 'money', 'number', 'percent');--> statement-breakpoint
CREATE TYPE "public"."review_action" AS ENUM('approved', 'corrected', 'carried_over');--> statement-breakpoint
CREATE TYPE "public"."review_status" AS ENUM('pending', 'approved', 'corrected', 'carried_over');--> statement-breakpoint
CREATE TABLE "document_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"document_id" uuid NOT NULL,
	"version_no" integer NOT NULL,
	"storage_key" text NOT NULL,
	"file_sha256" text NOT NULL,
	"file_size" integer NOT NULL,
	"original_filename" text,
	"parsed_text" text,
	"parser_version" text,
	"page_count" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "documents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"external_id" text,
	"type" text NOT NULL,
	"title" text NOT NULL,
	"latest_version_no" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "documents_external_id_unique" UNIQUE("external_id")
);
--> statement-breakpoint
CREATE TABLE "extracted_values" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"version_id" uuid NOT NULL,
	"extraction_id" uuid NOT NULL,
	"field" text NOT NULL,
	"field_type" "field_type" NOT NULL,
	"value" text,
	"raw_value" text,
	"evidence" text,
	"evidence_start" integer,
	"evidence_end" integer,
	"gap_reason" text,
	"carry_status" "carry_status" NOT NULL,
	"prev_value_id" uuid,
	"review_status" "review_status" DEFAULT 'pending' NOT NULL,
	"current_review_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "extracted_values_gap_ck" CHECK (("extracted_values"."value" is null) = ("extracted_values"."gap_reason" is not null))
);
--> statement-breakpoint
CREATE TABLE "extraction_attempts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"extraction_id" uuid NOT NULL,
	"attempt_no" integer NOT NULL,
	"provider" text NOT NULL,
	"model" text NOT NULL,
	"prompt" jsonb NOT NULL,
	"raw_response" jsonb,
	"error" text,
	"input_tokens" integer,
	"output_tokens" integer,
	"started_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "extractions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"version_id" uuid NOT NULL,
	"status" "extraction_status" DEFAULT 'queued' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"lease_token" uuid,
	"lease_expires_at" timestamp with time zone,
	"last_error" text,
	"baseline_version_id" uuid,
	"superseded_by_version_id" uuid,
	"queued_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "reviews" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"value_id" uuid NOT NULL,
	"action" "review_action" NOT NULL,
	"corrected_value" text,
	"note" text,
	"reviewer" text NOT NULL,
	"carried_from_review_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "reviews_carried_ck" CHECK (("reviews"."action" = 'carried_over') = ("reviews"."carried_from_review_id" is not null))
);
--> statement-breakpoint
ALTER TABLE "document_versions" ADD CONSTRAINT "document_versions_document_id_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."documents"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "extracted_values" ADD CONSTRAINT "extracted_values_version_id_document_versions_id_fk" FOREIGN KEY ("version_id") REFERENCES "public"."document_versions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "extracted_values" ADD CONSTRAINT "extracted_values_extraction_id_extractions_id_fk" FOREIGN KEY ("extraction_id") REFERENCES "public"."extractions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "extracted_values" ADD CONSTRAINT "extracted_values_prev_value_id_extracted_values_id_fk" FOREIGN KEY ("prev_value_id") REFERENCES "public"."extracted_values"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "extraction_attempts" ADD CONSTRAINT "extraction_attempts_extraction_id_extractions_id_fk" FOREIGN KEY ("extraction_id") REFERENCES "public"."extractions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "extractions" ADD CONSTRAINT "extractions_version_id_document_versions_id_fk" FOREIGN KEY ("version_id") REFERENCES "public"."document_versions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "extractions" ADD CONSTRAINT "extractions_baseline_version_id_document_versions_id_fk" FOREIGN KEY ("baseline_version_id") REFERENCES "public"."document_versions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "extractions" ADD CONSTRAINT "extractions_superseded_by_version_id_document_versions_id_fk" FOREIGN KEY ("superseded_by_version_id") REFERENCES "public"."document_versions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_value_id_extracted_values_id_fk" FOREIGN KEY ("value_id") REFERENCES "public"."extracted_values"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_carried_from_review_id_reviews_id_fk" FOREIGN KEY ("carried_from_review_id") REFERENCES "public"."reviews"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "document_versions_doc_version_uq" ON "document_versions" USING btree ("document_id","version_no");--> statement-breakpoint
CREATE UNIQUE INDEX "extracted_values_version_field_uq" ON "extracted_values" USING btree ("version_id","field");--> statement-breakpoint
CREATE INDEX "extracted_values_review_idx" ON "extracted_values" USING btree ("version_id","review_status");--> statement-breakpoint
CREATE INDEX "extraction_attempts_extraction_idx" ON "extraction_attempts" USING btree ("extraction_id");--> statement-breakpoint
CREATE UNIQUE INDEX "extractions_version_uq" ON "extractions" USING btree ("version_id");--> statement-breakpoint
CREATE INDEX "extractions_active_idx" ON "extractions" USING btree ("status","updated_at") WHERE "extractions"."status" in ('queued','extracting');--> statement-breakpoint
CREATE INDEX "reviews_value_idx" ON "reviews" USING btree ("value_id","created_at");