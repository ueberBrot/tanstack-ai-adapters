import { uuidV4Unsafe } from "effect/crypto/SecureRandom";
import * as Data from "effect/Data";
import * as Base64 from "effect/encoding/Base64";
import { pipe } from "effect/Function";
import * as MutableHashMap from "effect/MutableHashMap";
import type * as Host from "effect/net/Host";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";

import type {
  Destination,
  ForwardRequest,
  NamedDestination,
} from "./request.ts";

export type MaskedHosts = Readonly<Record<string, readonly Host.DomainName[]>>;

interface Masked {
  readonly hosts: readonly Host.DomainName[];
  readonly name: string;
  readonly value: Redacted.Redacted;
}

class ValueNotSendable extends Data.TaggedError("ValueNotSendable")<{
  readonly name: string;
}> {
  override get message() {
    return `secrets.mask: the value of ${this.name} cannot go into a request header, because it has a line break or another character that is not printable ASCII`;
  }
}

const sendable = /^[ -~]*$/u;

const placeholders = /masked-[0-9a-f]{32}/gu;

const basicCredentials = /^(?<scheme>basic +)(?<credentials>\S+)$/iu;

const carriesCredentials = (header: string) =>
  /^(?:authorization|(?:.*[-_])?(?:api-?key|token))$/iu.test(header);

const newPlaceholder = () => `masked-${uuidV4Unsafe().replaceAll("-", "")}`;

type Swap = (text: string) => string;

const swapCredentials = (text: string, swap: Swap) => {
  const { credentials = "", scheme = "" } =
    basicCredentials.exec(text)?.groups ?? {};

  return Base64.decodeString(credentials).pipe(
    Result.map((decoded) => [decoded, swap(decoded)] as const),
    Result.match({
      onFailure: () => text,
      onSuccess: ([before, after]) =>
        before === after ? text : `${scheme}${Base64.encode(after)}`,
    })
  );
};

const swapIn = (
  text: string,
  lookUp: (placeholder: string) => Option.Option<string>
) =>
  text.replaceAll(placeholders, (placeholder) =>
    Option.getOrElse(lookUp(placeholder), () => placeholder)
  );

const isListed = ({ host }: Destination, hosts: Masked["hosts"]) =>
  host._tag === "Name" && hosts.includes(host.name);

export const makeMasks = (hostsOf: MaskedHosts) => {
  const known = MutableHashMap.empty<string, Masked>();

  const listed = new Set(Record.values(hostsOf).flat());

  const placeholderOf = (name: string, value: string) => {
    for (const [placeholder, masked] of known) {
      if (masked.name === name && Redacted.value(masked.value) === value) {
        return placeholder;
      }
    }

    const placeholder = newPlaceholder();

    MutableHashMap.set(known, placeholder, {
      hosts: hostsOf[name] ?? [],
      value: Redacted.make(value),
      name,
    });

    return placeholder;
  };

  const hideValue = (value: string, name: string) => {
    if (value === "" || !Record.has(hostsOf, name)) {
      return Result.succeed(value);
    }

    return sendable.test(value)
      ? Result.succeed(placeholderOf(name, value))
      : Result.fail(new ValueNotSendable({ name }));
  };

  const valueFor = (destination: Destination, placeholder: string) =>
    MutableHashMap.get(known, placeholder).pipe(
      Option.filter(({ hosts }) => isListed(destination, hosts)),
      Option.map(({ value }) => Redacted.value(value))
    );

  return {
    covers: (destination: Destination): destination is NamedDestination =>
      isListed(destination, [...listed]),
    hide: (variables: Readonly<Record<string, string>>) =>
      Result.all(
        pipe(
          variables,
          Record.map((value, name) => hideValue(value, name))
        )
      ),
    reveal: (request: ForwardRequest) => {
      const swap = (text: string) =>
        swapIn(text, (placeholder) =>
          valueFor(request.destination, placeholder)
        );

      return {
        ...request,
        headers: request.headers.map(
          ([name, value]) =>
            [
              name,
              carriesCredentials(name)
                ? swapCredentials(swap(value), swap)
                : value,
            ] as const
        ),
      } satisfies ForwardRequest;
    },
  };
};

export type Masks = ReturnType<typeof makeMasks>;
