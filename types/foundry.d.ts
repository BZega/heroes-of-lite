/**
 * Minimal ambient declarations for the Foundry VTT V14 surface this system uses.
 *
 * The community `fvtt-types` package is deliberately not used: its latest release
 * targets V13 and is still in beta, so it would type against the wrong namespaces
 * and bury real errors. This file covers only what Heroes of Lite actually calls,
 * and is accurate for V14.368.
 */

declare global {
  /* -------------------------------------------- */
  /*  Core documents                               */
  /* -------------------------------------------- */

  interface DocumentFlags {
    [scope: string]: Record<string, unknown> | undefined;
  }

  class FoundryDocument {
    readonly id: string;
    name: string;
    img: string;
    readonly uuid: string;
    readonly pack: string | null;
    readonly isOwner: boolean;
    readonly isEmbedded: boolean;
    readonly _stats?: { compendiumSource?: string | null };
    flags: DocumentFlags;
    update(data: Record<string, unknown>, operation?: Record<string, unknown>): Promise<this>;
    updateSource(changes: Record<string, unknown>, options?: Record<string, unknown>): Record<string, unknown>;
    delete(): Promise<this>;
    toObject(): Record<string, any>;
    prepareData(): void;
    _preCreate(data: Record<string, any>, options: Record<string, unknown>, user: unknown): Promise<boolean | void>;
    _preUpdate(data: Record<string, any>, options: Record<string, unknown>, user: GameUser): Promise<boolean | void>;
    getFlag(scope: string, key: string): unknown;
    setFlag(scope: string, key: string, value: unknown): Promise<this>;
    unsetFlag(scope: string, key: string): Promise<this>;
    sheet?: { render(force?: boolean): unknown; rendered?: boolean } | null;
  }

  /** An embedded collection behaves like a Map with array helpers bolted on. */
  interface EmbeddedCollection<T> extends Iterable<T> {
    readonly size: number;
    get(id: string): T | undefined;
    find(predicate: (value: T) => boolean): T | undefined;
    filter(predicate: (value: T) => boolean): T[];
    some(predicate: (value: T) => boolean): boolean;
    map<U>(transform: (value: T) => U): U[];
    contents: T[];
  }

  class ActiveEffect extends FoundryDocument {
    readonly parent: Actor | Item | null;
    disabled: boolean;
    origin: string;
    statuses: Set<string>;
    changes: EffectChange[];
    duration: { rounds?: number | null };
  }

  interface EffectChange {
    key: string;
    mode: number;
    value: string | number;
    priority?: number;
  }

  class Actor extends FoundryDocument {
    readonly type: string;
    system: any;
    static createDocuments(data: object[], operation?: Record<string, unknown>): Promise<Actor[]>;
    static updateDocuments(data: object[], operation?: Record<string, unknown>): Promise<Actor[]>;
    readonly items: EmbeddedCollection<Item>;
    readonly effects: EmbeddedCollection<ActiveEffect>;
    readonly statuses: Set<string>;
    /** Present only on a token's synthetic actor. */
    readonly token: TokenDocument | null;
    readonly prototypeToken: TokenDocument;
    getTokenDocument(data?: Record<string, unknown>): Promise<TokenDocument>;
    testUserPermission(user: GameUser, permission: string): boolean;
    clone(data?: Record<string, unknown>, options?: { keepId?: boolean }): this;
    getActiveTokens(linked?: boolean, document?: false): Token[];
    getActiveTokens(linked: boolean, document: true): TokenDocument[];
    createEmbeddedDocuments(name: 'ActiveEffect', data: object[]): Promise<ActiveEffect[]>;
    createEmbeddedDocuments(name: 'Item', data: object[]): Promise<Item[]>;
    createEmbeddedDocuments(name: string, data: object[]): Promise<FoundryDocument[]>;
    updateEmbeddedDocuments(name: string, updates: object[]): Promise<FoundryDocument[]>;
    deleteEmbeddedDocuments(name: string, ids: string[]): Promise<FoundryDocument[]>;
  }

  class Item extends FoundryDocument {
    readonly type: string;
    system: any;
    readonly actor: Actor | null;
    static createDocuments(data: object[], operation?: Record<string, unknown>): Promise<Item[]>;
    static updateDocuments(data: object[], operation?: Record<string, unknown>): Promise<Item[]>;
    static deleteDocuments(ids: string[], operation?: Record<string, unknown>): Promise<Item[]>;
    static implementation: {
      fromDropData(data: Record<string, any>): Promise<Item | null>;
    };
  }

  class TokenDocument extends FoundryDocument {
    sight: { enabled: boolean; range: number; visionMode: string };
    protected _prepareDetectionModes(): void;
    readonly actorId: string | null;
    readonly hidden: boolean;
    x: number;
    y: number;
    width: number;
    height: number;
    elevation: number;
    disposition: number;
    readonly actor: Actor | null;
    readonly actorLink: boolean;
    readonly parent: Scene | null;
    readonly object: { center: Point; visible?: boolean; checkCollision(destination: Point, options: { origin?: Point; type: 'move'; mode: 'any' }): boolean } | null;
    texture: { src: string };
    move(waypoints: MovementWaypoint[], options?: Record<string, unknown>): Promise<boolean>;
  }

  interface MovementWaypoint extends Point {
    elevation?: number;
  }

  interface TokenMovementData {
    origin: MovementWaypoint;
    destination: MovementWaypoint;
    passed: { waypoints: MovementWaypoint[] };
  }

  class TileDocument extends FoundryDocument {
    readonly parent: Scene | null;
    x: number;
    y: number;
    width: number;
    height: number;
    rotation: number;
    sort: number;
    hidden: boolean;
    texture: { src: string };
  }

  class Scene extends FoundryDocument {
    readonly walls: EmbeddedCollection<WallDocument>;
    readonly tokens: EmbeddedCollection<TokenDocument>;
    readonly regions: EmbeddedCollection<RegionDocument>;
    readonly tiles: EmbeddedCollection<TileDocument>;
    readonly grid: { size: number; distance: number; type?: number };
    readonly dimensions?: { sceneX: number; sceneY: number; sceneWidth: number; sceneHeight: number };
    createEmbeddedDocuments(name: 'Tile', data: object[]): Promise<TileDocument[]>;
    createEmbeddedDocuments(name: 'Token', data: object[]): Promise<TokenDocument[]>;
    updateEmbeddedDocuments(name: 'Token', data: object[], operation?: Record<string, unknown>): Promise<TokenDocument[]>;
  }

  class WallDocument extends FoundryDocument {
    readonly parent: Scene | null;
    c: [number, number, number, number];
    door: number;
    ds: number;
    move: number;
    sight: number;
    light: number;
    sound: number;
  }

  class RegionDocument extends FoundryDocument {
    readonly sort: number;
    readonly tokens: Set<TokenDocument>;
    readonly object: RegionObject | null;
    readonly parent: Scene | null;
  }

  interface RegionObject {
    testPoint(point: Point, elevation?: number): boolean;
  }

  interface Point {
    x: number;
    y: number;
  }

  /* -------------------------------------------- */
  /*  Chat, rolls and combat                       */
  /* -------------------------------------------- */

  class Roll {
    constructor(formula: string, data?: Record<string, unknown>);
    readonly total: number;
    readonly terms: RollTerm[];
    readonly dice: RollTerm[];
    evaluate(options?: Record<string, unknown>): Promise<this>;
    toMessage(data?: Record<string, unknown>): Promise<ChatMessage>;
  }

  interface RollTerm {
    results?: { result: number; active?: boolean }[];
  }

  class ChatMessage extends FoundryDocument {
    static create(data: Record<string, unknown>): Promise<ChatMessage>;
    static getSpeaker(options?: { actor?: Actor; token?: TokenDocument }): Record<string, unknown>;
  }

  class Combatant extends FoundryDocument {
    readonly parent: Combat;
    readonly actor: Actor | null;
    readonly token: TokenDocument | null;
    readonly hidden: boolean;
    readonly visible: boolean;
  }

  class Combat extends FoundryDocument {
    readonly combatants: EmbeddedCollection<Combatant>;
    readonly round: number;
    readonly combatant: Combatant | null;
    readonly scene: Scene | null;
    createEmbeddedDocuments(name: 'Combatant', data: object[]): Promise<Combatant[]>;
    endCombat(): Promise<unknown>;
  }

  /* -------------------------------------------- */
  /*  Compendiums and collections                  */
  /* -------------------------------------------- */

  interface CompendiumCollection<T = FoundryDocument> {
    readonly collection: string;
    readonly documentName: string;
    readonly locked: boolean;
    readonly index: Iterable<{ _id: string; name: string }>;
    readonly folders: Iterable<FoundryDocument>;
    metadata: { id: string; packageName: string; name: string };
    getDocuments(): Promise<T[]>;
    getIndex(options?: { fields?: string[] }): Promise<Iterable<Record<string, any>>>;
    configure(options: Record<string, unknown>): Promise<unknown>;
  }

  interface WorldCollection<T> extends Iterable<T> {
    get(id: string): T | undefined;
    find(predicate: (value: T) => boolean): T | undefined;
    filter(predicate: (value: T) => boolean): T[];
    readonly contents: T[];
    readonly size: number;
  }

  /* -------------------------------------------- */
  /*  Globals                                      */
  /* -------------------------------------------- */

  interface GameSettings {
    register(namespace: string, key: string, data: Record<string, unknown>): void;
    registerMenu(namespace: string, key: string, data: Record<string, unknown>): void;
    get(namespace: string, key: string): any;
    set(namespace: string, key: string, value: unknown): Promise<unknown>;
  }

  interface GameKeybindings {
    register(namespace: string, key: string, data: Record<string, unknown>): void;
  }

  interface GameUser {
    readonly id: string;
    readonly isGM: boolean;
    readonly isSelf: boolean;
    readonly targets: Set<Token>;
    readonly character: Actor | null;
    readonly active: boolean;
  }

  interface Game {
    actors: WorldCollection<Actor>;
    items: WorldCollection<Item>;
    scenes: WorldCollection<Scene>;
    packs: WorldCollection<CompendiumCollection> & { get(id: string): CompendiumCollection | undefined };
    combat: Combat | null;
    combats?: WorldCollection<Combat>;
    users: { activeGM: GameUser | null; get(id: string): GameUser | undefined; contents: GameUser[] };
    user: GameUser;
    settings: GameSettings;
    socket: {
      on(event: string, callback: (message: unknown) => void): void;
      emit(event: string, message: unknown): void;
    };
    keybindings: GameKeybindings;
    i18n: { localize(key: string): string; format(key: string, data?: Record<string, unknown>): string };
    system: { id: string; version: string };
    /** The system's own API surface, assigned at ready. */
    heroesOfLite?: Record<string, unknown>;
  }

  const game: Game;

  class Token {
    control(options?: { releaseOthers?: boolean }): boolean;
    on(event: string, callback: () => void): this;
    off(event: string, callback: () => void): this;
    getSnappedPosition(position: Point): Point;
    initializeVisionSource(options?: { deleted?: boolean }): void;
    readonly id: string;
    readonly name: string;
    readonly document: TokenDocument;
    readonly actor: Actor | null;
    readonly center: Point;
    readonly x: number;
    readonly y: number;
    readonly scene: Scene | null;
  }

  interface Canvas {
    interface?: { grid: {
      addHighlightLayer(name: string): unknown;
      destroyHighlightLayer(name: string): void;
      highlightPosition(name: string, options: Point & { color: number; border: number; alpha: number }): void;
    } };
    visibility?: { testVisibility(point: Point, options: { tolerance: number; object?: Token | null }): boolean };
    perception: { update(flags: { refreshVision?: boolean; initializeVision?: boolean }): void };
    grid: { size: number; distance: number } | null;
    tokens: { controlled: Token[]; placeables: Token[] } | null;
    scene: Scene | null;
    stage?: { pivot: Point };
    tiles?: { controlled: { document: TileDocument }[]; activate(): unknown };
    regions?: { controlled: { document: RegionDocument }[] };
    walls?: { controlled: { document: WallDocument }[] };
  }

  const canvas: Canvas | null;

  interface Notifications {
    info(message: string, options?: Record<string, unknown>): void;
    warn(message: string, options?: Record<string, unknown>): void;
    error(message: string, options?: Record<string, unknown>): void;
  }

  /** Always present by the time system code runs. */
  const ui: {
    combat?: { render(options: { force: boolean }): Promise<unknown> };
    notifications: Notifications;
    controls?: { element: HTMLElement; render?(options?: Record<string, unknown>): Promise<unknown> };
    nav?: { element: HTMLElement };
  };

  interface HooksStatic {
    on(hook: string, callback: (...args: any[]) => unknown): number;
    once(hook: string, callback: (...args: any[]) => unknown): number;
    off(hook: string, id: number): void;
    call(hook: string, ...args: unknown[]): boolean;
    callAll(hook: string, ...args: unknown[]): boolean;
  }

  const Hooks: HooksStatic;

  interface StatusEffectConfig {
    id: string;
    name: string;
    img: string;
  }

  interface Config {
    Actor: { documentClass: unknown; dataModels: Record<string, unknown> };
    Item: { documentClass: unknown; dataModels: Record<string, unknown> };
    statusEffects: StatusEffectConfig[];
    specialStatusEffects: Record<string, string>;
    [key: string]: any;
  }

  const CONFIG: Config;

  const CONST: {
    ACTIVE_EFFECT_MODES: Record<string, number>;
    TOKEN_DISPOSITIONS: Record<string, number>;
    [key: string]: any;
  };

  const Handlebars: {
    registerHelper(name: string, fn: (...args: any[]) => unknown): void;
    compile(template: string): (context: unknown) => string;
  };

  /* -------------------------------------------- */
  /*  foundry namespace                            */
  /* -------------------------------------------- */

  interface DataFieldOptions {
    required?: boolean;
    nullable?: boolean;
    blank?: boolean;
    initial?: unknown;
    integer?: boolean;
    min?: number;
    max?: number;
    choices?: readonly string[] | Record<string, string>;
    label?: string;
  }

  class DataField {
    constructor(options?: DataFieldOptions);
  }

  class SchemaFieldClass extends DataField {
    constructor(fields: Record<string, DataField>, options?: DataFieldOptions);
  }

  class ArrayFieldClass extends DataField {
    constructor(element: DataField, options?: DataFieldOptions);
  }

  class TypeDataModelBase {
    static defineSchema(): Record<string, DataField>;
    readonly parent: any;
    readonly schema: unknown;
    prepareBaseData(): void;
    prepareDerivedData(): void;
    updateSource(changes: Record<string, unknown>): Record<string, unknown>;
    toObject(source?: boolean): Record<string, any>;
  }

  /** Base class for ApplicationV2 sheets; typed loosely since we only subclass it. */
  class ApplicationV2Base {
    constructor(options?: Record<string, unknown>);
    static DEFAULT_OPTIONS: Record<string, any>;
    static PARTS: Record<string, { template: string }>;
    readonly element: HTMLElement;
    readonly position: { left: number; top: number };
    readonly document: any;
    options: Record<string, any>;
    render(options?: boolean | Record<string, unknown>): Promise<this>;
    close(options?: Record<string, unknown>): Promise<this>;
    _prepareContext(options?: Record<string, unknown>): Promise<Record<string, any>>;
    _onRender(context: Record<string, any>, options: Record<string, unknown>): void;
    _onClose(options: Record<string, unknown>): void;
    _prepareSubmitData(
      event: Event | null,
      form: HTMLFormElement,
      formData: unknown,
      updateData?: Record<string, unknown>
    ): Record<string, any>;
    _onDrop(event: DragEvent): Promise<unknown> | unknown;
  }

  namespace foundry {
    namespace abstract {
      /** Base class for system DataModels. */
      class TypeDataModel extends TypeDataModelBase {}
    }

    namespace data {
      const fields: {
        SchemaField: typeof SchemaFieldClass;
        ArrayField: typeof ArrayFieldClass;
        StringField: new (options?: DataFieldOptions) => DataField;
        NumberField: new (options?: DataFieldOptions) => DataField;
        BooleanField: new (options?: DataFieldOptions) => DataField;
        ObjectField: new (options?: DataFieldOptions) => DataField;
        HTMLField: new (options?: DataFieldOptions) => DataField;
        FilePathField: new (options?: DataFieldOptions) => DataField;
      };
    }

    namespace documents {
      class Folder extends FoundryDocument {
        static createDocuments(data: object[], operation?: Record<string, unknown>): Promise<Folder[]>;
      }
      const collections: {
        Actors: { registerSheet(scope: string, sheet: unknown, options: Record<string, unknown>): void };
        Items: { registerSheet(scope: string, sheet: unknown, options: Record<string, unknown>): void };
      };
    }

    namespace applications {
      namespace apps {
        class FilePicker {
          static implementation: new (options: Record<string, unknown>) => {
            browse(): Promise<unknown>;
          };
        }
      }
      namespace api {
        /** Base class for ApplicationV2 windows. */
        class ApplicationV2 extends ApplicationV2Base {}
        function HandlebarsApplicationMixin<T extends abstract new (...args: any[]) => any>(Base: T): T;
        class DialogV2 {
          static confirm(options: Record<string, unknown>): Promise<boolean>;
          static prompt(options: Record<string, unknown>): Promise<unknown>;
          static wait(options: Record<string, unknown>): Promise<unknown>;
        }
      }

      namespace sheets {
        class ActorSheetV2 extends ApplicationV2Base {}
        class ItemSheetV2 extends ApplicationV2Base {}
      }

      namespace ux {
        const TextEditor: {
          implementation: {
            getDragEventData(event: DragEvent): Record<string, any> | null;
            enrichHTML(content: string, options?: Record<string, unknown>): Promise<string>;
          };
        };
      }

      namespace handlebars {
        function renderTemplate(path: string, data: unknown): Promise<string>;
        function loadTemplates(paths: string[]): Promise<unknown>;
      }
    }

    namespace utils {
      function deepClone<T>(value: T): T;
      function mergeObject<T extends object>(original: T, other?: object, options?: Record<string, unknown>): T;
      function getProperty(object: object, key: string): any;
      function setProperty(object: object, key: string, value: unknown): boolean;
      function expandObject(object: Record<string, unknown>): Record<string, any>;
      function flattenObject(object: object): Record<string, any>;
      function randomID(length?: number): string;
      function fromUuid(uuid: string): Promise<FoundryDocument | null>;
    }
  }

  function fromUuid(uuid: string): Promise<FoundryDocument | null>;

  /** Foundry extends the Math global. */
  interface Math {
    clamp(value: number, min: number, max: number): number;
  }
}

export {};
