package models

import (
	"context"

	"github.com/jackc/pgx/v5/pgxpool"
)

// SeedModel is a verified registry entry. Every hash, size and revision
// below was taken from the publisher's Hugging Face repository metadata (Git
// LFS object id = SHA-256) on 2026-12-05 and pinned to that commit, so the
// download URL is immutable.
type SeedModel struct {
	Slug, Name, Publisher, Description, License, LicenseURL string
	CommercialUse                                           bool
	Params                                                  int64
	Quant                                                   string
	Size                                                    int64
	SHA256, Repo, Rev, File                                 string
	Ctx, RAMMB                                              int
	Status                                                  string
	PriceIn, PriceOut                                       int64
}

// RequiredRAMMB values are conservative estimates: file size + KV cache for
// a 4K context + ~150 MB runtime overhead. They gate scheduling, they are not
// benchmarks.
var Seed = []SeedModel{
	{
		Slug: "qwen2.5-0.5b-instruct-q4_k_m", Name: "Qwen2.5 0.5B Instruct", Publisher: "Qwen",
		Description: "Compact multilingual instruction model. Fast on phones and CPUs; good for short answers and drafting.",
		License:     "apache-2.0", LicenseURL: "https://huggingface.co/Qwen/Qwen2.5-0.5B-Instruct/blob/main/LICENSE", CommercialUse: true,
		Params: 494_000_000, Quant: "Q4_K_M", Size: 491400032,
		SHA256: "74a4da8c9fdbcd15bd1f6d01d621410d31c6fc00986f5eb687824e7b93d7a9db",
		Repo:   "Qwen/Qwen2.5-0.5B-Instruct-GGUF", Rev: "9217f5db79a29953eb74d5343926648285ec7e67", File: "qwen2.5-0.5b-instruct-q4_k_m.gguf",
		Ctx: 32768, RAMMB: 900, Status: "approved", PriceIn: 20_000, PriceOut: 40_000,
	},
	// Q4_0 builds: the quantization llama.cpp's OpenCL backend accelerates on
	// Adreno phone GPUs (Q4_K_M mostly falls back to the CPU there). Apple
	// Metal accelerates every quantization listed here.
	{
		Slug: "qwen2.5-0.5b-instruct-q4_0", Name: "Qwen2.5 0.5B Instruct (GPU)", Publisher: "Qwen",
		Description: "Q4_0 build of Qwen2.5 0.5B for phone GPUs (Adreno via OpenCL, Apple via Metal). Recommended for contributing a phone.",
		License:     "apache-2.0", LicenseURL: "https://huggingface.co/Qwen/Qwen2.5-0.5B-Instruct/blob/main/LICENSE", CommercialUse: true,
		Params: 494_000_000, Quant: "Q4_0", Size: 428730208,
		SHA256: "7671c0c304e6ce5a7fc577bcb12aba01e2c155cc2efd29b2213c95b18edaf6ed",
		Repo:   "Qwen/Qwen2.5-0.5B-Instruct-GGUF", Rev: "9217f5db79a29953eb74d5343926648285ec7e67", File: "qwen2.5-0.5b-instruct-q4_0.gguf",
		Ctx: 32768, RAMMB: 850, Status: "approved", PriceIn: 20_000, PriceOut: 40_000,
	},
	{
		Slug: "qwen2.5-1.5b-instruct-q4_0", Name: "Qwen2.5 1.5B Instruct (GPU)", Publisher: "Qwen",
		Description: "Q4_0 build of Qwen2.5 1.5B for phones with a recent GPU and 6 GB+ RAM.",
		License:     "apache-2.0", LicenseURL: "https://huggingface.co/Qwen/Qwen2.5-1.5B-Instruct/blob/main/LICENSE", CommercialUse: true,
		Params: 1_540_000_000, Quant: "Q4_0", Size: 1066227232,
		SHA256: "dcd819ff094852c38faba6873d8ff0c9d51eadb2844539e52042ae5d647bbfdb",
		Repo:   "Qwen/Qwen2.5-1.5B-Instruct-GGUF", Rev: "91cad51170dc346986eccefdc2dd33a9da36ead9", File: "qwen2.5-1.5b-instruct-q4_0.gguf",
		Ctx: 32768, RAMMB: 1650, Status: "approved", PriceIn: 50_000, PriceOut: 100_000,
	},
	{
		Slug: "llama-3.2-1b-instruct-q4_k_m", Name: "Llama 3.2 1B Instruct", Publisher: "Meta (GGUF by bartowski)",
		Description: "Small Llama model for on-device assistants. Llama 3.2 Community License: acceptable-use policy and attribution requirements apply.",
		License:     "llama3.2", LicenseURL: "https://huggingface.co/meta-llama/Llama-3.2-1B-Instruct/blob/main/LICENSE.txt", CommercialUse: true,
		Params: 1_240_000_000, Quant: "Q4_K_M", Size: 807694464,
		SHA256: "6f85a640a97cf2bf5b8e764087b1e83da0fdb51d7c9fab7d0fece9385611df83",
		Repo:   "bartowski/Llama-3.2-1B-Instruct-GGUF", Rev: "067b946cf014b7c697f3654f621d577a3e3afd1c", File: "Llama-3.2-1B-Instruct-Q4_K_M.gguf",
		Ctx: 131072, RAMMB: 1400, Status: "pending", PriceIn: 40_000, PriceOut: 80_000,
	},
	{
		Slug: "qwen2.5-1.5b-instruct-q4_k_m", Name: "Qwen2.5 1.5B Instruct", Publisher: "Qwen",
		Description: "Balanced quality and speed. Recommended for GPU workers and recent flagship phones.",
		License:     "apache-2.0", LicenseURL: "https://huggingface.co/Qwen/Qwen2.5-1.5B-Instruct/blob/main/LICENSE", CommercialUse: true,
		Params: 1_540_000_000, Quant: "Q4_K_M", Size: 1117320736,
		SHA256: "6a1a2eb6d15622bf3c96857206351ba97e1af16c30d7a74ee38970e434e9407e",
		Repo:   "Qwen/Qwen2.5-1.5B-Instruct-GGUF", Rev: "91cad51170dc346986eccefdc2dd33a9da36ead9", File: "qwen2.5-1.5b-instruct-q4_k_m.gguf",
		Ctx: 32768, RAMMB: 1700, Status: "approved", PriceIn: 50_000, PriceOut: 100_000,
	},
	{
		Slug: "smollm2-1.7b-instruct-q4_k_m", Name: "SmolLM2 1.7B Instruct", Publisher: "Hugging Face",
		Description: "Open-data English model tuned for instruction following and rewriting.",
		License:     "apache-2.0", LicenseURL: "https://huggingface.co/HuggingFaceTB/SmolLM2-1.7B-Instruct", CommercialUse: true,
		Params: 1_710_000_000, Quant: "Q4_K_M", Size: 1055609536,
		SHA256: "decd2598bc2c8ed08c19adc3c8fdd461ee19ed5708679d1c54ef54a5a30d4f33",
		Repo:   "HuggingFaceTB/SmolLM2-1.7B-Instruct-GGUF", Rev: "2d4a76a30b4af41ecd395c35725ac11688d4cfe4", File: "smollm2-1.7b-instruct-q4_k_m.gguf",
		Ctx: 8192, RAMMB: 1700, Status: "approved", PriceIn: 50_000, PriceOut: 100_000,
	},
}

// SeedModels upserts the verified seed models. Status and pricing of existing
// rows are left alone so admin decisions survive re-seeding.
func SeedModels(ctx context.Context, pool *pgxpool.Pool) (int, error) {
	n := 0
	for _, s := range Seed {
		url := "https://huggingface.co/" + s.Repo + "/resolve/" + s.Rev + "/" + s.File
		tag, err := pool.Exec(ctx, `INSERT INTO models (slug, name, publisher, description, license, license_url, commercial_use,
			parameter_count, format, quantization, size_bytes, sha256, download_url, source_repo, source_revision,
			context_length, required_ram_mb, platforms, status, price_input_per_mtok, price_output_per_mtok)
			VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'gguf',$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)
			ON CONFLICT (slug) DO UPDATE SET name=EXCLUDED.name, description=EXCLUDED.description, license_url=EXCLUDED.license_url,
			  download_url=EXCLUDED.download_url, size_bytes=EXCLUDED.size_bytes, sha256=EXCLUDED.sha256,
			  source_revision=EXCLUDED.source_revision, required_ram_mb=EXCLUDED.required_ram_mb, updated_at=now()`,
			s.Slug, s.Name, s.Publisher, s.Description, s.License, s.LicenseURL, s.CommercialUse, s.Params, s.Quant, s.Size,
			s.SHA256, url, s.Repo, s.Rev, s.Ctx, s.RAMMB, []string{"android", "ios", "linux"}, s.Status, s.PriceIn, s.PriceOut)
		if err != nil {
			return n, err
		}
		n += int(tag.RowsAffected())
	}
	return n, nil
}
