import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import type { CatalogProduct } from "./catalog.ts";

// This script discovers Trader Joe's current food category, downloads every
// page in that category, validates the response, and saves a small local catalog.
type JsonObject = Record<string, unknown>;

type ProductsPage = {
	items: CatalogProduct[];
	currentPage: number;
	totalPages: number;
	totalCount?: number;
};

const BASE_URL = "https://www.traderjoes.com";
const PRODUCTS_PATH = "/home/products";
const STORE_CODE = "800";
const PAGE_SIZE = 100;
// Package scripts run from the project root, so this resolves to data/products.json.
const OUTPUT_PATH = resolve(process.cwd(), "data", "products.json");

// Narrow unknown JSON values before reading properties from them.
function isObject(value: unknown): value is JsonObject {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Recursively searches the page model because navigationItems is nested inside
 * content blocks whose exact position may change when Trader Joe's edits the page.
 */
function findFoodCategoryHref(value: unknown): string | undefined {
	if (Array.isArray(value)) {
		for (const item of value) {
			const href = findFoodCategoryHref(item);

			if (href) {
				return href;
			}
		}

		return undefined;
	}

	if (!isObject(value)) {
		return undefined;
	}

	if (Array.isArray(value.navigationItems)) {
		for (const item of value.navigationItems) {
			if (
				isObject(item) &&
				typeof item.href === "string" &&
				/^\/home\/products\/category\/food-\d+$/.test(item.href)
			) {
				return item.href;
			}
		}
	}

	for (const child of Object.values(value)) {
		const href = findFoodCategoryHref(child);

		if (href) {
			return href;
		}
	}

	return undefined;
}

// The page model normally provides a separate Magento API host. Falling back to
// /api keeps the URL valid if Trader Joe's serves the API from its main domain.
function getMagentoHost(model: unknown): string {
	if (!isObject(model) || !isObject(model.environmentVariables)) {
		return "/api";
	}

	const host = model.environmentVariables.MAGENTO_HOST;

	return typeof host === "string" && host.length > 0 ? host : "/api";
}

// Centralize HTTP and content-type checks so callers only handle parsed JSON.
async function getJson(response: Response, description: string): Promise<unknown> {
	if (!response.ok) {
		throw new Error(`${description} failed with HTTP ${response.status}`);
	}

	if (!response.headers.get("content-type")?.includes("application/json")) {
		throw new Error(`${description} returned a non-JSON response`);
	}

	return response.json();
}

// GraphQL pagination values must be whole numbers greater than zero.
function readPositiveInteger(
	value: unknown,
	description: string,
): number {
	if (!Number.isInteger(value) || (value as number) < 1) {
		throw new Error(`${description} must be a positive integer`);
	}

	return value as number;
}

/**
 * Converts an untrusted GraphQL response into the small shape the scraper uses.
 * Keeping this validation at the API boundary prevents malformed data from being
 * silently written to the local catalog.
 */
function parseProductsPage(value: unknown, requestedPage: number): ProductsPage {
	if (!isObject(value)) {
		throw new Error(`SearchProducts page ${requestedPage} was not an object`);
	}

	if (Array.isArray(value.errors) && value.errors.length > 0) {
		const messages = value.errors.map((error) =>
			isObject(error) && typeof error.message === "string"
				? error.message
				: "Unknown GraphQL error",
		);

		throw new Error(messages.join("; "));
	}

	const data = value.data;
	const products = isObject(data) ? data.products : undefined;
	const pageInfo = isObject(products) ? products.page_info : undefined;
	const items = isObject(products) ? products.items : undefined;

	if (!isObject(products) || !isObject(pageInfo) || !Array.isArray(items)) {
		throw new Error(
			`SearchProducts page ${requestedPage} did not contain products and pagination data`,
		);
	}

	const currentPage = readPositiveInteger(
		pageInfo.current_page,
		`SearchProducts page ${requestedPage} current_page`,
	);
	const totalPages = readPositiveInteger(
		pageInfo.total_pages,
		`SearchProducts page ${requestedPage} total_pages`,
	);

	if (currentPage !== requestedPage) {
		throw new Error(
			`SearchProducts requested page ${requestedPage} but received page ${currentPage}`,
		);
	}

	// Strip every API item down to the fields the POC currently needs.
	const parsedItems = items.map((item, index): CatalogProduct => {
		if (
			!isObject(item) ||
			typeof item.sku !== "string" ||
			item.sku.length === 0 ||
			typeof item.item_title !== "string" ||
			item.item_title.length === 0
		) {
			throw new Error(
				`SearchProducts page ${requestedPage} item ${index + 1} is missing a SKU or title`,
			);
		}

		return {
			sku: item.sku,
			item_title: item.item_title,
		};
	});

	const totalCount = products.total_count;

	if (
		totalCount !== undefined &&
		(!Number.isInteger(totalCount) || (totalCount as number) < 0)
	) {
		throw new Error(
			`SearchProducts page ${requestedPage} total_count must be a non-negative integer`,
		);
	}

	return {
		items: parsedItems,
		currentPage,
		totalPages,
		totalCount: totalCount as number | undefined,
	};
}

// Request only the product fields required by the local application, plus the
// metadata needed to continue through every result page.
function buildSearchRequest(categoryId: string, currentPage: number): RequestInit {
	return {
		method: "POST",
		headers: {
			Accept: "application/json",
			"Content-Type": "application/json",
		},
		body: JSON.stringify({
			operationName: "SearchProducts",
			variables: {
				categoryId,
				currentPage,
				pageSize: PAGE_SIZE,
				storeCode: STORE_CODE,
				availability: "1",
			},
			query: `
				query SearchProducts(
					$categoryId: String
					$currentPage: Int
					$pageSize: Int
					$storeCode: String = "543"
					$availability: String = "1"
				) {
					products(
						filter: {
							category_id: { eq: $categoryId }
							store_code: { eq: $storeCode }
							availability: { match: $availability }
							published: { eq: "1" }
						}
						currentPage: $currentPage
						pageSize: $pageSize
					) {
						items {
							sku
							item_title
						}
						total_count
						page_info {
							current_page
							total_pages
						}
					}
				}
			`,
		}),
	};
}

// A fixed title/SKU ordering makes products.json stable between identical runs.
function compareProducts(left: CatalogProduct, right: CatalogProduct): number {
	if (left.item_title !== right.item_title) {
		return left.item_title < right.item_title ? -1 : 1;
	}

	if (left.sku === right.sku) {
		return 0;
	}

	return left.sku < right.sku ? -1 : 1;
}

/**
 * Discovers the API configuration, walks all result pages, and returns one
 * deterministic product record per SKU.
 */
async function fetchCatalog(): Promise<{
	products: CatalogProduct[];
	reportedTotal?: number;
}> {
	// The public page model contains both the food category ID and the API host.
	const modelResponse = await fetch(`${BASE_URL}${PRODUCTS_PATH}.model.json`);
	const model = await getJson(modelResponse, "Products model request");
	const foodCategoryHref = findFoodCategoryHref(model);

	if (!foodCategoryHref) {
		throw new Error("Could not find the food category link");
	}

	const categoryId = foodCategoryHref.match(/-(\d+)$/)?.[1];

	if (!categoryId) {
		throw new Error(`Could not get a category ID from ${foodCategoryHref}`);
	}

	const magentoHost = getMagentoHost(model).replace(/\/+$/, "");
	const graphqlUrl = new URL(`${magentoHost}/graphql`, BASE_URL);
	const productsBySku = new Map<string, CatalogProduct>();
	let currentPage = 1;
	let totalPages = 1;
	let reportedTotal: number | undefined;

	// totalPages comes from each response, allowing the loop to follow the API's
	// own pagination rather than guessing from total_count.
	do {
		const response = await fetch(
			graphqlUrl,
			buildSearchRequest(categoryId, currentPage),
		);
		const json = await getJson(response, `SearchProducts page ${currentPage}`);
		const page = parseProductsPage(json, currentPage);

		reportedTotal ??= page.totalCount;
		totalPages = page.totalPages;

		// The API may repeat a product across pages. SKU is its stable identity.
		for (const product of page.items) {
			const existingProduct = productsBySku.get(product.sku);

			// Fail rather than arbitrarily choosing a title when duplicate records
			// disagree, since that would make the generated catalog unreliable.
			if (
				existingProduct &&
				existingProduct.item_title !== product.item_title
			) {
				throw new Error(
					`SKU ${product.sku} has conflicting titles: "${existingProduct.item_title}" and "${product.item_title}"`,
				);
			}

			productsBySku.set(product.sku, product);
		}

		currentPage += 1;
	} while (currentPage <= totalPages);

	return {
		products: [...productsBySku.values()].sort(compareProducts),
		reportedTotal,
	};
}

// Write the complete result only after every page has been fetched and validated.
async function main(): Promise<void> {
	const { products, reportedTotal } = await fetchCatalog();

	await mkdir(dirname(OUTPUT_PATH), { recursive: true });
	await writeFile(OUTPUT_PATH, `${JSON.stringify(products, null, 2)}\n`, "utf8");

	const reportedTotalMessage =
		reportedTotal === undefined ? "" : `; API reported ${reportedTotal}`;

	console.log(
		`Wrote ${products.length} unique products to ${OUTPUT_PATH}${reportedTotalMessage}`,
	);
}

// Report a concise CLI error and ensure package scripts exit unsuccessfully.
main().catch((error: unknown) => {
	console.error(error instanceof Error ? error.message : error);
	process.exitCode = 1;
});
