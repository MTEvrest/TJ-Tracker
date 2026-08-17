# Trader Joe's Product Tracker

A local-first proof of concept for keeping track of Trader Joe's food products you have tried and choosing an untried product at random.

The project currently includes a TypeScript catalog generator. It retrieves the Trader Joe's food catalog, validates the response, removes duplicate SKUs, sorts the products, and writes a minimal local dataset containing each product's SKU and title.

The planned interface will be a single-page Next.js application with search, tried and untried filters, progress tracking, and an animated random picker. Tried-item state will be kept in browser storage for the initial proof of concept.

## Setup

Install the dependencies with pnpm:

```bash
pnpm install
```

## Refresh the product catalog

Run the catalog generator:

```bash
pnpm catalog:refresh
```

The generated catalog is written to `data/products.json`. The `data` directory is intentionally excluded from Git because the catalog can be regenerated locally.
