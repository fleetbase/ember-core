import Service from '@ember/service';
import Evented from '@ember/object/evented';
import { tracked } from '@glimmer/tracking';
import { inject as service } from '@ember/service';
import { dasherize } from '@ember/string';
import { A, isArray } from '@ember/array';
import MenuItem from '../../contracts/menu-item';
import MenuPanel from '../../contracts/menu-panel';

/**
 * MenuManagerService
 *
 * Manages all menu items and panels in the application.
 * Uses RegistryService for storage, providing cross-engine access.
 *
 * @class MenuService
 * @extends Service
 */

/** The fields of a registered panel that hold a value, so a later registration only fills the gaps. */
function definedOnly(panel) {
    return Object.fromEntries(Object.entries(panel).filter(([, value]) => value !== null && value !== undefined));
}

/** Options a panel registered by title can carry beyond slug, icon and priority. */
function panelExtras(options) {
    const extras = {};
    if (options.description) extras.description = options.description;
    if (options.group !== undefined) extras.group = options.group === true;
    return extras;
}

/** Whether a registration states an order, rather than taking the default. */
function hasGivenPriority(panelOrTitle, options) {
    if (options.priority !== undefined) return true;
    if (panelOrTitle instanceof MenuPanel) return panelOrTitle._options?.priority !== undefined;
    return typeof panelOrTitle === 'object' && panelOrTitle !== null && panelOrTitle.priority !== undefined;
}

export default class MenuService extends Service.extend(Evented) {
    @service('universe/registry-service') registry;
    @service universe;

    /**
     * Reference to the root Ember Application Instance.
     * Used for registering components/services to the application container
     * for cross-engine sharing.
     */
    @tracked applicationInstance = null;

    /**
     * Set the application instance (for consistency with other services)
     *
     * @method setApplicationInstance
     * @param {Application} application The root application instance
     */
    setApplicationInstance(application) {
        this.applicationInstance = application;
    }

    /**
     * Wrap an onClick handler to automatically pass menuItem and universe as parameters
     *
     * @private
     * @method #wrapOnClickHandler
     * @param {Function} onClick The original onClick function
     * @param {Object} menuItem The menu item object
     * @returns {Function} Wrapped onClick function
     */
    #wrapOnClickHandler(onClick, menuItem) {
        const universe = this.universe;
        return function () {
            return onClick(menuItem, universe);
        };
    }

    /**
     * Normalize a menu item input to a plain object
     *
     * @private
     * @method #normalizeMenuItem
     * @param {MenuItem|String|Object} input MenuItem instance, title, or object
     * @param {String} route Optional route
     * @param {Object} options Optional options
     * @returns {Object} Normalized menu item object
     */
    #normalizeMenuItem(input, route = null, options = {}) {
        let menuItemObj;

        if (input instanceof MenuItem) {
            menuItemObj = input.toObject();
        } else if (typeof input === 'object' && input !== null && !input.title) {
            menuItemObj = input;
        } else if (typeof input === 'string') {
            const menuItem = new MenuItem(input, route);

            // Apply options
            Object.keys(options).forEach((key) => {
                if (key === 'icon') menuItem.withIcon(options[key]);
                else if (key === 'priority') menuItem.withPriority(options[key]);
                else if (key === 'component') menuItem.withComponent(options[key]);
                else if (key === 'slug') menuItem.withSlug(options[key]);
                else if (key === 'section') menuItem.inSection(options[key]);
                else if (key === 'index') menuItem.atIndex(options[key]);
                else if (key === 'type') menuItem.withType(options[key]);
                else if (key === 'wrapperClass') menuItem.withWrapperClass(options[key]);
                else if (key === 'queryParams') menuItem.withQueryParams(options[key]);
                else if (key === 'onClick') menuItem.withOnClick(options[key]);
                else if (key === 'color') menuItem.withColor(options[key]);
                else if (key === 'status') menuItem.withStatus(options[key]);
                else if (key === 'badge') menuItem.withBadge(options[key]);
                else if (key === 'shortcut') menuItem.withShortcut(options[key]);
                else if (key === 'group') menuItem.inGroup(options[key]);
                else menuItem.setOption(key, options[key]);
            });

            menuItemObj = menuItem.toObject();
        } else {
            menuItemObj = input;
        }

        // Wrap onClick handler to automatically pass menuItem and universe
        if (menuItemObj && typeof menuItemObj.onClick === 'function') {
            menuItemObj.onClick = this.#wrapOnClickHandler(menuItemObj.onClick, menuItemObj);
        }

        return menuItemObj;
    }

    /**
     * Normalize a menu panel input to a plain object
     *
     * @private
     * @method #normalizeMenuPanel
     * @param {MenuPanel|String|Object} input MenuPanel instance, title, or object
     * @param {Array} items Optional items
     * @param {Object} options Optional options
     * @returns {Object} Normalized menu panel object
     */
    #normalizeMenuPanel(input, items, options) {
        if (input instanceof MenuPanel) {
            return input.toObject();
        }

        if (typeof input === 'object' && input !== null && !input.title) {
            return input;
        }

        // A definition object gets a panel's defaults (its slug above all), so it can be joined.
        if (typeof input === 'object' && input !== null) {
            return new MenuPanel(input).toObject();
        }

        if (typeof input === 'string') {
            const panel = new MenuPanel(input, items);

            if (options.slug) panel.withSlug(options.slug);
            if (options.icon) panel.withIcon(options.icon);
            if (options.priority) panel.withPriority(options.priority);

            return { ...panel.toObject(), ...panelExtras(options) };
        }

        return input;
    }

    // ============================================================================
    // Registration Methods
    // ============================================================================

    /**
     * Register a header menu item
     *
     * @method registerHeaderMenuItem
     * @param {MenuItem|String} menuItemOrTitle MenuItem instance or title
     * @param {String} route Optional route (if first param is string)
     * @param {Object} options Optional options (if first param is string)
     */
    registerHeaderMenuItem(itemOrTitle, route = null, options = {}) {
        const menuItem = this.#normalizeMenuItem(itemOrTitle, route, options);
        this.registry.register('header', 'menu-item', menuItem.slug, menuItem);

        // Auto-register each shortcut as a first-class header menu item so that
        // they appear in the customiser's "All Extensions" list and can be found
        // by id in allItems when pinned to the bar.
        if (isArray(menuItem.shortcuts)) {
            for (const sc of menuItem.shortcuts) {
                const scId = sc.id ?? dasherize(menuItem.id + '-sc-' + sc.title);
                const scSlug = sc.slug ?? scId;

                // Build a first-class item that supports the full MenuItem
                // property surface.  Each property falls back to the parent's
                // value so shortcuts inherit sensible defaults without the
                // consumer having to repeat them.
                const scItem = {
                    // ── Identity ──────────────────────────────────────────────
                    id: scId,
                    slug: scSlug,
                    title: sc.title,
                    text: sc.text ?? sc.title,
                    label: sc.label ?? sc.title,
                    view: sc.view ?? scId,

                    // ── Routing ───────────────────────────────────────────────
                    route: sc.route ?? menuItem.route,
                    section: sc.section ?? null,
                    queryParams: sc.queryParams ?? {},
                    routeParams: sc.routeParams ?? [],

                    // ── Icons (full surface) ──────────────────────────────────
                    icon: sc.icon ?? menuItem.icon,
                    iconPrefix: sc.iconPrefix ?? menuItem.iconPrefix,
                    iconSize: sc.iconSize ?? menuItem.iconSize ?? null,
                    iconClass: sc.iconClass ?? menuItem.iconClass ?? null,
                    iconComponent: sc.iconComponent ?? null,
                    iconComponentOptions: sc.iconComponentOptions ?? {},

                    // ── Metadata ──────────────────────────────────────────────
                    description: sc.description ?? null,
                    // Shortcuts inherit parent tags so they surface under the
                    // same search terms; shortcut-specific tags take precedence.
                    tags: isArray(sc.tags) ? sc.tags : isArray(menuItem.tags) ? menuItem.tags : null,

                    // ── Behaviour ─────────────────────────────────────────────
                    onClick: sc.onClick ?? null,
                    // Shortcuts that share a route (told apart by query params) say when they are current.
                    activeWhen: typeof sc.activeWhen === 'function' ? sc.activeWhen : null,
                    disabled: sc.disabled ?? false,
                    // Shortcuts without their own permission inherit the parent's,
                    // so the header never offers a module the user cannot open.
                    permission: sc.permission ?? menuItem.permission ?? null,
                    type: sc.type ?? 'default',
                    buttonType: sc.buttonType ?? null,

                    // ── Dock metadata (shell phase 2) ─────────────────────────
                    // Colour and group follow the parent module; status, badge
                    // and keyboard shortcut belong to the shortcut itself.
                    color: sc.color ?? menuItem.color ?? null,
                    group: sc.group ?? menuItem.group ?? null,
                    status: MenuItem.normalizeStatus(sc.status),
                    badge: sc.badge ?? null,
                    shortcut: sc.shortcut ?? null,

                    // ── Styling ───────────────────────────────────────────────
                    class: sc.class ?? null,
                    inlineClass: sc.inlineClass ?? null,
                    wrapperClass: sc.wrapperClass ?? null,

                    // ── Internal flags ────────────────────────────────────────
                    _isShortcut: true,
                    _parentTitle: menuItem.title,
                    _parentId: menuItem.id,
                    priority: (menuItem.priority ?? 0) + 1,
                    _isMenuItem: true,
                };
                this.registry.register('header', 'menu-item', scSlug, scItem);
                this.trigger('menuItem.registered', scItem, 'header');
            }
        }

        // Trigger event for backward compatibility
        this.trigger('menuItem.registered', menuItem, 'header');
    }

    /**
     * Register an admin menu item
     *
     * @method registerAdminMenuItem
     * @param {MenuItem|String} itemOrTitle MenuItem instance or title
     * @param {String} route Optional route (if first param is string)
     * @param {Object} options Optional options (if first param is string)
     */
    registerAdminMenuItem(itemOrTitle, route = null, options = {}) {
        const menuItem = this.#normalizeMenuItem(itemOrTitle, route, options);
        this.registry.register('console:admin', 'menu-item', menuItem.slug, menuItem);

        // Trigger event for backward compatibility
        this.trigger('menuItem.registered', menuItem, 'console:admin');
    }

    /**
     * Register an organization menu item
     *
     * @method registerOrganizationMenuItem
     * @param {MenuItem|String} menuItemOrTitle MenuItem instance or title
     * @param {Object} options Optional options
     */
    registerOrganizationMenuItem(menuItemOrTitle, options = {}) {
        const menuItem = this.#normalizeMenuItem(menuItemOrTitle, options.route || 'console.virtual', options);

        if (!menuItem.section) {
            menuItem.section = 'settings';
        }

        this.registry.register('console:account', 'menu-item', `organization:${menuItem.slug}`, menuItem);
    }

    /**
     * Register a user menu item
     *
     * @method registerUserMenuItem
     * @param {MenuItem|String} menuItemOrTitle MenuItem instance or title
     * @param {Object} options Optional options
     */
    registerUserMenuItem(menuItemOrTitle, options = {}) {
        const menuItem = this.#normalizeMenuItem(menuItemOrTitle, options.route || 'console.virtual', options);

        if (!menuItem.section) {
            menuItem.section = 'account';
        }

        this.registry.register('console:account', 'menu-item', `user:${menuItem.slug}`, menuItem);
    }

    /**
     * Register an admin menu panel: a group of pages in System admin.
     *
     * Registering a slug that is already registered joins that panel instead of
     * replacing it: the new items are added to the ones it has (an item with the
     * same slug replaces the earlier one), and the panel keeps the title, icon,
     * description and order it was first registered with, filling in only what
     * that registration left out. This is how an extension adds a page to a core
     * group (Fleet-Ops' Navigator app joins `platform`) or to another
     * extension's group.
     *
     * Options: `slug`, `icon`, `priority` (orders the groups), `description`,
     * and `group: true` for a panel that is a rail group of its own (Billing)
     * rather than an extension's pages listed under Extensions.
     *
     * @method registerAdminMenuPanel
     * @param {MenuPanel|String} panelOrTitle MenuPanel instance or title
     * @param {Array} items Optional items array (if first param is string)
     * @param {Object} options Optional options (if first param is string)
     */
    registerAdminMenuPanel(panelOrTitle, items = [], options = {}) {
        const panel = this.#normalizeMenuPanel(panelOrTitle, items, options);
        // Nothing rejects a value that is not a panel: it is stored as it came.
        if (typeof panel !== 'object' || panel === null) {
            this.registry.register('console:admin', 'menu-panel', undefined, panel);
            this.trigger('menuPanel.registered', panel, 'console:admin');
            return;
        }

        const registered = (panel.items ?? []).map((item) => this.#registerAdminPanelItem(panel, item));
        const existing = panel.slug ? this.registry.getRegistry('console:admin', 'menu-panel').find((candidate) => candidate?.slug === panel.slug) : null;

        const priorityGiven = hasGivenPriority(panelOrTitle, options);

        if (existing) {
            const kept = (existing.items ?? []).filter((item) => !registered.some((added) => added.view === item.view));
            const merged = { ...panel, ...definedOnly(existing), items: [...kept, ...registered], _priorityGiven: existing._priorityGiven || priorityGiven };
            // A panel joined before anything ordered it takes the first order given.
            if (!existing._priorityGiven && priorityGiven) {
                merged.priority = panel.priority;
            }
            this.registry.register('console:admin', 'menu-panel', panel.slug, merged);
            this.trigger('menuPanel.registered', merged, 'console:admin');
            return;
        }

        panel.items = registered;
        panel._priorityGiven = priorityGiven;
        this.registry.register('console:admin', 'menu-panel', panel.slug, panel);

        // Trigger event for backward compatibility
        this.trigger('menuPanel.registered', panel, 'console:admin');
    }

    /**
     * A panel item is addressed by its panel: /admin/<panel slug>?view=<item slug>.
     *
     * @method #registerAdminPanelItem
     * @private
     */
    #registerAdminPanelItem(panel, item) {
        const menuItem = this.#normalizeMenuItem(item);

        // A panel item's slug is its panel's (the URL segment), its own slug becomes the view
        // (the query param), and it has no section: /admin/fleet-ops?view=navigator-app.
        const itemSlug = menuItem.slug;
        menuItem.slug = panel.slug;
        menuItem.view = itemSlug;
        menuItem.section = null;

        // Marked so it is not listed again among the plain admin items.
        menuItem._isPanelItem = true;
        menuItem._panelSlug = panel.slug;

        // Keyed by panel and view, so two panels may each have an item with the same slug.
        this.registry.register('console:admin', 'menu-item', `${panel.slug}:${itemSlug}`, menuItem);

        // Trigger event for backward compatibility
        this.trigger('menuItem.registered', menuItem, 'console:admin');

        return menuItem;
    }

    /**
     * Register a settings menu item
     *
     * @method registerSettingsMenuItem
     * @param {MenuItem|String} menuItemOrTitle MenuItem instance or title
     * @param {Object} options Optional options
     */
    registerSettingsMenuItem(menuItemOrTitle, options = {}) {
        const menuItem = this.#normalizeMenuItem(menuItemOrTitle, options.route || 'console.settings.virtual', options);

        this.registry.register('console:settings', 'menu-item', menuItem.slug, menuItem);
    }

    /**
     * Register a menu item to a custom registry
     *
     * Supports two patterns:
     * 1. Original: registerMenuItem(registryName, title, options)
     * 2. New: registerMenuItem(registryName, menuItemInstance)
     *
     * @method registerMenuItem
     * @param {String} registryName Registry name (e.g., 'auth:login', 'engine:fleet-ops')
     * @param {String|MenuItem} titleOrMenuItem Menu item title string or MenuItem instance
     * @param {Object} options Optional options (only used with title string)
     */
    registerMenuItem(registryName, titleOrMenuItem, options = {}) {
        let menuItem;

        // Normalize the menu item first (handles both MenuItem instances and string titles)
        if (titleOrMenuItem instanceof MenuItem) {
            menuItem = this.#normalizeMenuItem(titleOrMenuItem);
        } else {
            // Original pattern: title string + options
            const title = titleOrMenuItem;
            const route = options.route || `console.${dasherize(registryName)}.virtual`;

            // Set defaults matching original behavior
            const slug = options.slug || '~';

            menuItem = this.#normalizeMenuItem(title, route, {
                ...options,
                slug,
            });
        }

        // Apply finalView normalization consistently for ALL menu items
        // If slug === view, set view to null to prevent redundant query params
        // This matches the legacy behavior: const finalView = (slug === view) ? null : view;
        if (menuItem.slug && menuItem.view && menuItem.slug === menuItem.view) {
            menuItem.view = null;
        }

        // Register the menu item. Items registered by title share the '~' slug (their URL is
        // `virtual/~?view=<view>`), so they are keyed by view or title instead; keyed by '~'
        // each would replace the one before it.
        const key = menuItem.slug && menuItem.slug !== '~' ? menuItem.slug : (menuItem.view ?? menuItem.title);
        this.registry.register(registryName, 'menu-item', key, menuItem);

        // Trigger event
        this.trigger('menuItem.registered', menuItem, registryName);
    }

    // ============================================================================
    // Getter Methods (Improved DX)
    // ============================================================================

    /**
     * Get menu items from a registry
     *
     * @method getMenuItems
     * @param {String} registryName Registry name (e.g., 'engine:fleet-ops')
     * @returns {Array} Menu items
     */
    getMenuItems(registryName) {
        return this.registry.getRegistry(registryName, 'menu-item');
    }

    /**
     * Get menu panels from a registry
     *
     * @method getMenuPanels
     * @param {String} registryName Registry name (e.g., 'engine:fleet-ops')
     * @returns {Array} Menu panels
     */
    getMenuPanels(registryName) {
        return this.registry.getRegistry(registryName, 'menu-panel');
    }

    /**
     * Lookup a menu item from a registry
     *
     * @method lookupMenuItem
     * @param {String} registryName Registry name
     * @param {String} slug Menu item slug
     * @param {String} view Optional view
     * @param {String} section Optional section
     * @returns {Object|null} Menu item or null
     */
    lookupMenuItem(registryName, slug, view = null, section = null) {
        const items = this.getMenuItems(registryName);
        return items.find((item) => {
            const slugMatch = item.slug === slug;
            const viewMatch = !view || item.view === view;
            const sectionMatch = !section || item.section === section;
            return slugMatch && viewMatch && sectionMatch;
        });
    }

    /**
     * Alias for lookupMenuItem
     *
     * @method getMenuItem
     * @param {String} registryName Registry name
     * @param {String} slug Menu item slug
     * @param {String} view Optional view
     * @param {String} section Optional section
     * @returns {Object|null} Menu item or null
     */
    getMenuItem(registryName, slug, view = null, section = null) {
        return this.lookupMenuItem(registryName, slug, view, section);
    }

    /**
     * Get header menu items
     *
     * @method getHeaderMenuItems
     * @returns {Array} Header menu items sorted by priority
     */
    getHeaderMenuItems() {
        const items = this.registry.getRegistry('header', 'menu-item');
        // Sort extensions by priority first, then append shortcuts at the end.
        // Shortcuts must never interleave with extensions in the sorted list
        // because the default bar is built by slicing the first N items — if
        // shortcuts sort between extensions (e.g. priority 1.1 between 1 and 2)
        // they would displace real extensions from the default pinned bar.
        // A(...).filter() returns a plain array, which has no sortBy, so the
        // result has to be re-wrapped before sorting.
        const extensions = A(A(items).filter((i) => !i._isShortcut)).sortBy('priority');
        const shortcuts = A(items).filter((i) => i._isShortcut);
        return A([...extensions, ...shortcuts]);
    }

    /**
     * Get organization menu items
     *
     * @method getOrganizationMenuItems
     * @returns {Array} Organization menu items
     */
    getOrganizationMenuItems() {
        return this.registry.getAllFromPrefix('console:account', 'menu-item', 'organization:');
    }

    /**
     * Get user menu items
     *
     * @method getUserMenuItems
     * @returns {Array} User menu items
     */
    getUserMenuItems() {
        return this.registry.getAllFromPrefix('console:account', 'menu-item', 'user:');
    }

    /**
     * Get admin menu panels
     *
     * @method getAdminMenuPanels
     * @returns {Array} Admin panels sorted by priority
     */
    getAdminMenuPanels() {
        const panels = this.registry.getRegistry('console:admin', 'menu-panel');
        return A(panels).sortBy('priority');
    }

    /**
     * Alias for getAdminMenuPanels
     *
     * @method getAdminPanels
     * @returns {Array} Admin panels
     */
    getAdminPanels() {
        return this.getAdminMenuPanels();
    }

    /**
     * Get admin menu items
     * Excludes items that belong to panels (to prevent duplication)
     *
     * @method getAdminMenuItems
     * @returns {Array} Admin menu items (excluding panel items)
     */
    getAdminMenuItems() {
        const items = this.registry.getRegistry('console:admin', 'menu-item');
        // Filter out panel items to prevent duplication in the UI
        return items.filter((item) => !item._isPanelItem);
    }

    /**
     * Get menu items from a specific panel
     *
     * @method getMenuItemsFromPanel
     * @param {String} panelSlug Panel slug
     * @returns {Array} Menu items belonging to the panel
     */
    getMenuItemsFromPanel(panelSlug) {
        const items = this.registry.getRegistry('console:admin', 'menu-item');
        return items.filter((item) => item._panelSlug === panelSlug);
    }

    /**
     * Get settings menu items
     *
     * @method getSettingsMenuItems
     * @returns {Array} Settings menu items
     */
    getSettingsMenuItems() {
        return this.registry.getRegistry('console:settings', 'menu-item');
    }

    /**
     * Get settings menu panels
     *
     * @method getSettingsMenuPanels
     * @returns {Array} Settings menu panels
     */
    getSettingsMenuPanels() {
        const panels = this.registry.getRegistry('console:settings', 'menu-panel');
        return A(panels).sortBy('priority');
    }
    // ============================================================================
    // Computed Getters (for template access)
    // ============================================================================

    /**
     * Get header menu items (computed getter)
     *
     * @computed headerMenuItems
     * @returns {Array} Header menu items
     */
    get headerMenuItems() {
        return this.getHeaderMenuItems();
    }

    /**
     * Get organization menu items (computed getter)
     *
     * @computed organizationMenuItems
     * @returns {Array} Organization menu items
     */
    get organizationMenuItems() {
        return this.getOrganizationMenuItems();
    }

    /**
     * Get user menu items (computed getter)
     *
     * @computed userMenuItems
     * @returns {Array} User menu items
     */
    get userMenuItems() {
        return this.getUserMenuItems();
    }

    /**
     * Get admin menu items (computed getter)
     *
     * @computed adminMenuItems
     * @returns {Array} Admin menu items
     */
    get adminMenuItems() {
        return this.getAdminMenuItems();
    }

    /**
     * Get admin menu panels (computed getter)
     *
     * @computed adminMenuPanels
     * @returns {Array} Admin menu panels
     */
    get adminMenuPanels() {
        return this.getAdminMenuPanels();
    }

    /**
     * Get settings menu items (computed getter)
     *
     * @computed settingsMenuItems
     * @returns {Array} Settings menu items
     */
    get settingsMenuItems() {
        return this.getSettingsMenuItems();
    }

    /**
     * Get settings menu panels (computed getter)
     *
     * @computed settingsMenuPanels
     * @returns {Array} Settings menu panels
     */
    get settingsMenuPanels() {
        return this.getSettingsMenuPanels();
    }
}
