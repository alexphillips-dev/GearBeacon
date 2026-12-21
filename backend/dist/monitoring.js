"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.monitoring = void 0;
function categoryProducts(props, category) {
    // A valid list can be empty. Missing list fields cannot establish an omission.
    if (props.error || (props.products === undefined && props.subCategories === undefined)) {
        throw new Error('Store category did not contain a product list.');
    }
    const found = new Map();
    function collect(products) {
        if (!Array.isArray(products))
            throw new Error('Invalid category product list.');
        for (const product of products) {
            if (typeof product?.slug !== 'string' || !product.slug.trim() || !Array.isArray(product.variants)
                || !product.variants.some((variant) => variant && typeof variant === 'object'
                    && (!('isVisibleInStore' in variant) || variant.isVisibleInStore !== false))
                || product.variants.some((variant) => !variant || (variant.isVisibleInStore !== false && (typeof variant.status !== 'string' || !variant.status.trim())))) {
                throw new Error('Store product has incomplete identity or availability data.');
            }
            if (!found.has(product.slug))
                found.set(product.slug, { ...product, _category: category });
        }
    }
    if (props.subCategories !== undefined) {
        if (!Array.isArray(props.subCategories))
            throw new Error('Invalid Store subcategory list.');
        for (const group of props.subCategories)
            collect(group?.products);
    }
    if (props.products !== undefined)
        collect(props.products);
    return [...found.values()];
}
function health(region, staleAfterSeconds) {
    const stale = !region.lastSuccessAt || Date.now() - Date.parse(region.lastSuccessAt) > staleAfterSeconds * 1000;
    return { ok: region.catalogHealth === 'healthy' && !stale && !region.lastError, stale, staleAfterSeconds };
}
exports.monitoring = { categoryProducts, health };
