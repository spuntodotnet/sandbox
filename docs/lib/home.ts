// The home page (/): its words (English and French; the site serves the English), its links and its figures, as data
// the page (components/home-page.tsx) composes with the design system's blocks (`@spunto/design-system/marketing`).
// The order of the sections is the page's; what they say is here. Every figure is a `Fact` written out whole, with
// its source: lib/home.test.ts fails, and so does `vite build` (vite.config.ts, lib/check-home.ts), if one has none or
// if a text lacks a language.
//
// Taken whole on 2026-12-04 from the brand kit's « Moteur » edition (sandbox-2026-11-moteur, @spunto/brand-kit
// 0.17.0), which the page drew with the kit's `HomeEditionView` until 2026-12-09; the family's words and links from
// the kit's product registry, same version. The figures come from this repository (README.md « Measured »,
// the « Benchmarks » page of the docs (Spunto CMS, « Doc Sandbox »)): a figure that changes there changes here.
// `*stars*`: the words in the signal's colour.

import type { Locale } from './shared';

export type { Locale };
export type Words = Record<Locale, string>;

/** A figure: a value, what it counts, and where it was measured — printed under the row. */
export type Fact = { id: string; value: Words; label: Words; source: string };
export type Action = { label: Words; href: string; variant?: 'primary' | 'ghost' };
export type Item = { title: Words; text: Words };

const MEASURED_ON = 'GCP n2-standard-8, nested virtualization, a small box (1 vCPU, 2 GB), 2026-11-25';
const BENCHMARKS = 'spuntodotnet/sandbox @ ac4a9b8, README.md « Measured »; the « Benchmarks » page of the docs (Spunto CMS, « Doc Sandbox ») (docs/site @ f0639c5)';

export const HOME = {
  // The page's <title> and description, as search engines and shares show them.
  meta: {
    title: {
      en: 'Spunto Sandbox — Firecracker microVMs on your own machine',
      fr: 'Spunto Sandbox — Des microVM Firecracker sur votre propre machine',
    },
    description: {
      en: 'An OCI image in, a microVM in seconds. A pause keeps the memory, a fork copies a running VM. Open source, self-hosted: the engine behind Spunto Cloud.',
      fr: 'Une image OCI en entrée, une microVM en quelques secondes. Une pause garde la mémoire, un fork copie une VM qui tourne. Open source, auto-hébergé : le moteur derrière Spunto Cloud.',
    },
  },

  hero: {
    kicker: {
      en: 'Open source · Apache-2.0 · the engine of Spunto Cloud',
      fr: 'Open source · Apache-2.0 · le moteur de Spunto Cloud',
    },
    title: {
      en: 'Firecracker microVMs, *on your own machine*.',
      fr: 'Des microVM Firecracker, *sur votre propre machine*.',
    },
    lede: {
      en:
        'An OCI image in, a microVM in seconds. A pause keeps the memory: every process waits in its RAM and carries on at the resume, milliseconds later. A fork copies a running one. The engine that runs Spunto Cloud, with a daemon, a CLI and a TypeScript SDK around it.',
      fr:
        'Une image OCI en entrée, une microVM en quelques secondes. Une pause garde la mémoire : chaque processus attend dans sa RAM et continue à la reprise, quelques millisecondes plus tard. Un fork copie une boîte qui tourne. Le moteur qui fait tourner Spunto Cloud, avec un démon, une CLI et un SDK TypeScript autour.',
    },
    command: 'curl -fsSL https://sandbox.spunto.net/install.sh | sudo sh',
    actions: [
      { label: { en: 'Quickstart', fr: 'Démarrage rapide' }, href: '/docs/quickstart' },
      { label: { en: 'GitHub', fr: 'GitHub' }, href: 'https://github.com/spuntodotnet/sandbox', variant: 'ghost' },
    ] as Action[],
  },

  session: {
    title: { en: 'Pause it. Resume it. *It carries on.*', fr: 'En pause. Reprise. *Elle continue.*' },
    kicker: { en: 'sbx, in a terminal', fr: 'sbx, dans un terminal' },
    heading: { en: 'A box that picks up *where it stopped*.', fr: 'Une boîte qui reprend *où elle en était*.' },
    text: {
      en:
        'sbx run makes a microVM from ubuntu:24.04, and a counter runs in it. sbx pause writes its RAM and stops it: nothing runs, nothing is lost. sbx resume brings the same process back, counting from where it was; sbx fork makes a second box with the same memory, counting too. Each output comes after as long as the command took when it was measured.',
      fr:
        'sbx run fait une microVM depuis ubuntu:24.04, et un compteur y tourne. sbx pause écrit sa RAM et l’arrête : plus rien ne tourne, rien n’est perdu. sbx resume ramène le même processus, qui compte depuis où il en était ; sbx fork fait une seconde boîte avec la même mémoire, qui compte aussi. Chaque sortie arrive après le temps que la commande a pris quand on l’a mesurée.',
    },
    // The terminal's own words (its lines are the CLI's, in English: lib/session.ts).
    measured: { en: 'played at the speed it was measured', fr: 'joué à la vitesse mesurée' },
  },

  how: {
    title: { en: 'Five commands. *One microVM.*', fr: 'Cinq commandes. *Une microVM.*' },
    steps: [
      {
        title: { en: 'Make a box', fr: 'Faites une boîte' },
        text: {
          en:
            'From any OCI image: ubuntu, node, python, your own. The first box of an image pulls and unpacks it; the next ones boot in about two seconds.',
          fr:
            'Depuis n’importe quelle image OCI : ubuntu, node, python, la vôtre. La première boîte d’une image la tire et la dépaquette ; les suivantes démarrent en deux secondes environ.',
        },
        command: 'sbx run ubuntu:24.04 --name hello',
      },
      {
        title: { en: 'Work in it', fr: 'Travaillez dedans' },
        text: {
          en: 'A command, a shell (sbx shell), a file in or out (sbx cp), one of its ports on your localhost (sbx port-forward).',
          fr: 'Une commande, un shell (sbx shell), un fichier qui entre ou sort (sbx cp), un de ses ports sur votre localhost (sbx port-forward).',
        },
        command: 'sbx exec hello -- uname -a',
      },
      {
        title: { en: 'Pause it', fr: 'Mettez-la en pause' },
        text: {
          en: 'Its RAM written, its VMM stopped: a paused box holds no memory and no CPU on the host, only its memory file on disk.',
          fr: 'Sa RAM écrite, son VMM arrêté : une boîte en pause ne tient ni mémoire ni CPU sur la machine, seulement son fichier mémoire sur disque.',
        },
        command: 'sbx pause hello',
      },
      {
        title: { en: 'Resume it', fr: 'Reprenez-la' },
        text: {
          en: 'Every process back where it was. It never stopped: it was frozen.',
          fr: 'Chaque processus là où il en était. Il ne s’est jamais arrêté : il était figé.',
        },
        command: 'sbx resume hello',
      },
      {
        title: { en: 'Fork it', fr: 'Forkez-la' },
        text: {
          en: 'A second VM, same memory, same processes, with its own disks from then on: what one writes, the other does not see.',
          fr: 'Une seconde VM, même mémoire, mêmes processus, avec ses propres disques à partir de là : ce que l’une écrit, l’autre ne le voit pas.',
        },
        command: 'sbx fork hello --name hello-2',
      },
    ] as (Item & { command: string })[],
  },

  measured: {
    title: {
      en: 'Measured on a nested cloud VM. *Bare metal is faster.*',
      fr: 'Mesuré sur une VM de cloud imbriquée. *Sur machine nue, c’est plus rapide.*',
    },
    facts: [
      {
        id: 'sandbox-run',
        value: { en: '2.5 s', fr: '2,5 s' },
        label: {
          en: 'a new microVM, its image already there: sbx run ubuntu:24.04',
          fr: 'une nouvelle microVM, son image déjà là : sbx run ubuntu:24.04',
        },
        source: `${BENCHMARKS} — ${MEASURED_ON}`,
      },
      {
        id: 'sandbox-pause',
        value: { en: '0.8 s', fr: '0,8 s' },
        label: { en: 'a pause: all of its RAM written, nothing runs', fr: 'une pause : toute sa RAM écrite, plus rien ne tourne' },
        source: `${BENCHMARKS} — ${MEASURED_ON}`,
      },
      {
        id: 'sandbox-resume',
        value: { en: '0.34 s', fr: '0,34 s' },
        label: {
          en: 'a resume (0.27 to 0.34 s), every process where it was, until its agent answers',
          fr: 'une reprise (0,27 à 0,34 s), chaque processus où il en était, jusqu’à ce que son agent réponde',
        },
        source: `${BENCHMARKS} (0.27 – 0.34 s) — ${MEASURED_ON}`,
      },
      {
        id: 'sandbox-fork',
        value: { en: '63 ms', fr: '63 ms' },
        label: { en: 'how long a fork pauses the box it copies (39 to 77 ms)', fr: 'le temps qu’un fork met en pause la boîte qu’il copie (39 à 77 ms)' },
        source: `${BENCHMARKS} (39 – 77 ms) — ${MEASURED_ON}`,
      },
      {
        id: 'sandbox-fork-copy',
        value: { en: '1.2 s', fr: '1,2 s' },
        label: { en: 'until the copy runs (0.9 to 1.2 s), same memory, same processes', fr: 'jusqu’à ce que la copie tourne (0,9 à 1,2 s), même mémoire, mêmes processus' },
        source: `${BENCHMARKS} (0.9 – 1.2 s) — ${MEASURED_ON}`,
      },
    ] as Fact[],
    /** What the page prints once under the figures (their `source`s, each with its own detail, stay in the data). */
    note: {
      en: 'Source: the « Measured » section of the README and the « Benchmarks » page of the docs. Measured on GCP n2-standard-8 (nested virtualization), a small box (1 vCPU, 2 GB), 2026-11-25.',
      fr: 'Source : la section « Measured » du README et la page « Benchmarks » de la doc. Mesuré sur GCP n2-standard-8 (virtualisation imbriquée), une boîte small (1 vCPU, 2 Go), le 25/11/2026.',
    },
  },

  metal: {
    title: { en: 'On Spunto Cloud’s *bare metal*.', fr: 'Sur les machines nues de *Spunto Cloud*.' },
    facts: [
      {
        id: 'sandbox-resume-metal',
        value: { en: '55–77 ms', fr: '55–77 ms' },
        label: { en: 'a resume on bare metal, daemon side', fr: 'une reprise sur machine nue, côté démon' },
        source: `${BENCHMARKS} « Bare metal » — Spunto Cloud's bare-metal OVH server, the engine's MMDS and drives refreshed`,
      },
      {
        id: 'sandbox-fork-disk',
        value: { en: '14 MB', fr: '14 Mo' },
        label: {
          en: "on disk for a fork's copy of a box holding 1.5 GB of RAM",
          fr: 'sur disque pour la copie d’une boîte qui tient 1,5 Go de RAM',
        },
        source: "the « Benchmarks » page of the docs (Spunto CMS, « Doc Sandbox ») (docs/site @ f0639c5) « Bare metal » — Spunto Cloud's bare-metal OVH server",
      },
    ] as Fact[],
    note: {
      en: 'Source: the « Bare metal » section of the « Benchmarks » page of the docs: Spunto Cloud’s bare-metal OVH server.',
      fr: 'Source : la section « Bare metal » de la page « Benchmarks » de la doc : le serveur nu OVH de Spunto Cloud.',
    },
  },

  why: {
    title: { en: 'Why *Firecracker*.', fr: 'Pourquoi *Firecracker*.' },
    lede: {
      en:
        'Measured on the same bare-metal server before the engine was written. A resume that takes as long as a boot keeps nothing worth keeping: that measurement is why the engine is Firecracker.',
      fr:
        'Mesuré sur le même serveur nu avant que le moteur soit écrit. Une reprise aussi longue qu’un démarrage ne garde rien qui vaille : c’est cette mesure qui a fait choisir Firecracker.',
    },
    them: { en: 'Incus (QEMU)', fr: 'Incus (QEMU)' },
    us: { en: 'Firecracker', fr: 'Firecracker' },
    rows: [
      {
        label: { en: 'Boot', fr: 'Démarrage' },
        them: { en: '9 to 11 s', fr: '9 à 11 s' },
        us: { en: '2.3 s, to a login prompt', fr: '2,3 s, jusqu’à l’invite de connexion' },
      },
      {
        label: { en: 'Resume, memory and all', fr: 'Reprise, mémoire comprise' },
        them: { en: '7.8 s: no faster than a boot', fr: '7,8 s : pas plus vite qu’un démarrage' },
        us: { en: '27 ms, snapshot/load and resume', fr: '27 ms, snapshot/load et reprise' },
      },
    ] as { label: Words; them: Words; us: Words }[],
    note: {
      en: 'Source: the « Benchmarks » page of the docs (« Against QEMU ») and the « Design notes » page, § 2. Incus and Firecracker on the same bare-metal OVH server; the 27 ms is the daemon side of a first trial.',
      fr: 'Source : la page « Benchmarks » de la doc (« Against QEMU ») et la page « Design notes », § 2. Incus et Firecracker sur le même serveur nu OVH ; les 27 ms sont le côté démon d’un premier essai.',
    },
    source:
      'spuntodotnet/sandbox, the « Benchmarks » page of the docs (Spunto CMS, « Doc Sandbox ») « Against QEMU » and the « Design notes » page § 2 (docs/site @ f0639c5): Incus and Firecracker on the same bare-metal OVH server, the 27 ms being the daemon side of a first trial',
  },

  box: {
    title: { en: 'A box is *a microVM*, not a container.', fr: 'Une boîte est *une microVM*, pas un conteneur.' },
    items: [
      {
        title: { en: 'Its own kernel', fr: 'Son propre noyau' },
        text: {
          en: 'Ours, built reproducibly, with what Docker needs: Docker works inside. Its own disks, its own network namespace.',
          fr: 'Le nôtre, construit de façon reproductible, avec ce qu’il faut à Docker : Docker marche dedans. Ses propres disques, son propre espace réseau.',
        },
      },
      {
        title: { en: 'Jailed, one by one', fr: 'En cellule, une par une' },
        text: {
          en: 'Each VMM runs under Firecracker’s jailer: a chroot, a uid of its own, no capability.',
          fr: 'Chaque VMM tourne sous le jailer de Firecracker : un chroot, un uid à lui, aucune capability.',
        },
      },
      {
        title: { en: 'Any OCI image', fr: 'N’importe quelle image OCI' },
        text: {
          en: 'Pulled and unpacked inside a throwaway microVM: an image is an archive from anywhere, and the host never untars it.',
          fr: 'Tirée et dépaquetée dans une microVM jetable : une image est une archive venue de n’importe où, et la machine ne la détare jamais.',
        },
      },
      {
        title: { en: 'Two disks, on ZFS', fr: 'Deux disques, sur ZFS' },
        text: {
          en: '/ is a copy-on-write clone of the image, /workspace is kept across rebuilds. A clone costs nothing; a box only takes what it writes.',
          fr: '/ est un clone copy-on-write de l’image, /workspace est gardé d’une reconstruction à l’autre. Un clone ne coûte rien ; une boîte ne prend que ce qu’elle écrit.',
        },
      },
      {
        title: { en: 'Out to the internet only', fr: 'Vers Internet, seulement' },
        text: {
          en: 'No box reaches the host, another box, a private network or a cloud’s metadata server; outgoing SMTP is closed. Nothing comes in: sbx port-forward is how you reach a port.',
          fr: 'Aucune boîte ne joint la machine, une autre boîte, un réseau privé ou le serveur de métadonnées d’un cloud ; le SMTP sortant est fermé. Rien n’entre : on joint un port par sbx port-forward.',
        },
      },
      {
        title: { en: 'Bounded', fr: 'Bornée' },
        text: {
          en: 'A CPU quota and an equal weight per box, a network ceiling and equal shares when the uplink is full, and a box only starts if the machine has room for it — never one the OOM killer would take a minute later.',
          fr: 'Un quota CPU et un poids égal par boîte, un plafond réseau et des parts égales quand le lien est plein, et une boîte ne démarre que si la machine a la place — jamais une que l’OOM killer prendrait une minute plus tard.',
        },
      },
    ] as Item[],
  },

  needs: {
    title: { en: 'What your machine *needs*.', fr: 'Ce qu’il faut à *votre machine*.' },
    lede: {
      en: 'The installer checks each of these and says what is missing. Not macOS, not ARM — not yet.',
      fr: 'L’installeur vérifie chacun et dit ce qui manque. Ni macOS, ni ARM — pas encore.',
    },
    items: [
      {
        title: { en: 'Linux x86_64 with KVM', fr: 'Linux x86_64 avec KVM' },
        text: {
          en: '/dev/kvm: a bare-metal server, or a cloud VM with nested virtualization.',
          fr: '/dev/kvm : un serveur nu, ou une VM de cloud avec la virtualisation imbriquée.',
        },
      },
      {
        title: { en: 'systemd and cgroup v2', fr: 'systemd et cgroup v2' },
        text: {
          en: 'Ubuntu 22.04+, Debian 12+. Others work; the installer only knows apt for missing packages.',
          fr: 'Ubuntu 22.04+, Debian 12+. D’autres marchent ; l’installeur ne connaît qu’apt pour les paquets manquants.',
        },
      },
      {
        title: { en: 'ZFS', fr: 'ZFS' },
        text: {
          en: 'A pool of yours, or one in a file to try it: --create-pool 100G.',
          fr: 'Un pool à vous, ou un dans un fichier pour essayer : --create-pool 100G.',
        },
      },
      {
        title: { en: 'root, for the daemon', fr: 'root, pour le démon' },
        text: {
          en: 'The VMMs themselves run unprivileged, each jailed. The installer adds you to the spunto-sandbox group: sbx without sudo from your next login.',
          fr: 'Les VMM eux-mêmes tournent sans privilèges, chacun en cellule. L’installeur vous ajoute au groupe spunto-sandbox : sbx sans sudo dès votre prochaine connexion.',
        },
      },
    ] as Item[],
  },

  sdk: {
    title: { en: 'From code: *@spunto/sandbox*.', fr: 'Depuis le code : *@spunto/sandbox*.' },
    lede: {
      en: 'The TypeScript SDK every sbx command is a call of. Node 22 or later, on the daemon’s unix socket — or another machine’s, with SBX_HOST and SBX_TOKEN. Underneath, a REST API with its OpenAPI spec.',
      fr: 'Le SDK TypeScript dont chaque commande sbx est un appel. Node 22 ou plus, sur le socket unix du démon — ou celui d’une autre machine, avec SBX_HOST et SBX_TOKEN. Dessous, une API REST et sa spec OpenAPI.',
    },
    code: `import { Sandbox } from "@spunto/sandbox"

const box = await Sandbox.create({ image: "node:24" })
const { stdout } = await box.exec("node -v")
await box.pause()             // RAM kept, nothing running
await box.resume()            // same processes, back in milliseconds
const copy = await box.fork() // a second box, same memory`,
    caption: { en: 'agent.ts', fr: 'agent.ts' },
  },

  faq: {
    title: { en: 'Questions', fr: 'Questions' },
    items: [
      {
        q: { en: 'How is it different from Spunto Cloud?', fr: 'Quelle différence avec Spunto Cloud ?' },
        a: {
          en: 'Spunto Cloud runs this engine on its own machines: the same microVMs, by the minute they run, a pause that stops the meter. It adds what a platform adds — an API and an MCP server for agents, a dashboard, projects, tasks delegated to coding agents, teams. Spunto Sandbox is the engine alone, on your hardware.',
          fr: 'Spunto Cloud fait tourner ce moteur sur ses machines : les mêmes microVM, à la minute où elles tournent, une pause qui arrête le compteur. Il ajoute ce qu’ajoute une plateforme — une API et un serveur MCP pour les agents, un tableau de bord, des projets, des tâches confiées à des agents de code, des équipes. Spunto Sandbox, c’est le moteur seul, sur votre matériel.',
        },
      },
      {
        q: { en: 'Does it run on a cloud VM?', fr: 'Ça tourne sur une VM de cloud ?' },
        a: {
          en: 'Yes, with nested virtualization (on GCP, --enable-nested-virtualization; most clouds have an equivalent, or a metal instance). The figures above were measured on one; bare metal is faster.',
          fr: 'Oui, avec la virtualisation imbriquée (sur GCP, --enable-nested-virtualization ; la plupart des clouds ont un équivalent, ou une instance nue). Les chiffres plus haut ont été mesurés sur l’une d’elles ; sur machine nue, c’est plus rapide.',
        },
      },
      {
        q: { en: 'What does a paused box cost?', fr: 'Que coûte une boîte en pause ?' },
        a: {
          en: 'No memory and no CPU on the host: only its memory file, on disk. A running box holds only what its guest touches, and what the guest frees goes back.',
          fr: 'Ni mémoire ni CPU sur la machine : seulement son fichier mémoire, sur disque. Une boîte qui tourne ne tient que ce que son invité touche, et ce qu’il libère est rendu.',
        },
      },
      {
        q: { en: 'Can I run Docker in a box?', fr: 'Peut-on lancer Docker dans une boîte ?' },
        a: {
          en: 'Yes. The guest kernel is ours, built with what Docker needs, all built in, and reproducibly: CI must produce exactly the pinned sha256 before it publishes.',
          fr: 'Oui. Le noyau invité est le nôtre, construit avec ce qu’il faut à Docker, tout intégré, et de façon reproductible : la CI doit retrouver exactement le sha256 épinglé avant de le publier.',
        },
      },
      {
        q: { en: 'Who may use it?', fr: 'Qui peut s’en servir ?' },
        a: {
          en: 'The API listens on /run/spunto-sandbox.sock, for root and the spunto-sandbox group: give that group as you would docker’s. Another machine reaches it on a TCP address with a token, behind TLS.',
          fr: 'L’API écoute sur /run/spunto-sandbox.sock, pour root et le groupe spunto-sandbox : donnez ce groupe comme vous donneriez celui de docker. Une autre machine la joint sur une adresse TCP avec un jeton, derrière du TLS.',
        },
      },
      {
        q: { en: 'macOS? ARM?', fr: 'macOS ? ARM ?' },
        a: { en: 'Not yet: Linux on x86_64, with KVM.', fr: 'Pas encore : Linux sur x86_64, avec KVM.' },
      },
      {
        q: { en: 'Is it really open source?', fr: 'C’est vraiment open source ?' },
        a: {
          en: 'Apache-2.0, built on Firecracker. It is the code that runs Spunto Cloud in production — written there first — with a daemon, a CLI and an SDK around it so that it runs on your machine without the rest of Spunto.',
          fr: 'Apache-2.0, construit sur Firecracker. C’est le code qui fait tourner Spunto Cloud en production — écrit là d’abord —, avec un démon, une CLI et un SDK autour pour qu’il tourne sur votre machine sans le reste de Spunto.',
        },
      },
    ] as { q: Words; a: Words }[],
  },

  // Each product in its own colours: `id` is also its paint in the design system (`data-product`).
  family: {
    title: { en: 'Same universe, *different tools*.', fr: 'Même univers, *outils différents*.' },
    lede: {
      en: 'Spunto Sandbox is the engine of Spunto Cloud. The rest of the family, each in its own colours.',
      fr: 'Spunto Sandbox est le moteur de Spunto Cloud. Le reste de la famille, chacun dans ses couleurs.',
    },
    look: { en: 'Have a look →', fr: 'Voir →' },
    products: [
      {
        id: 'cloud',
        name: 'Spunto Cloud',
        href: { en: 'https://spunto.net/spunto-cloud', fr: 'https://spunto.net/fr/spunto-cloud' },
        kind: { en: 'sandboxes by the minute', fr: 'des sandboxes à la minute' },
        promise: {
          en: 'Firecracker sandboxes for your code and your agents, billed by the minute.',
          fr: 'Des sandboxes Firecracker pour votre code et vos agents, facturées à la minute.',
        },
      },
      {
        id: 'desktop',
        name: 'Spunto Desktop',
        href: { en: 'https://desktop.spunto.net/', fr: 'https://desktop.spunto.net/fr' },
        kind: { en: 'a desktop for your agents', fr: 'un bureau pour vos agents' },
        promise: {
          en: 'Ubuntu desktops with a browser, one microVM each, that your agents lease and drive.',
          fr: 'Des bureaux Ubuntu avec navigateur, une microVM chacun, que vos agents réservent et pilotent.',
        },
      },
      {
        id: 'ci',
        name: 'Spunto CI',
        href: { en: 'https://ci.spunto.net/', fr: 'https://ci.spunto.net/fr' },
        kind: { en: 'GitHub Actions runners', fr: 'des runners GitHub Actions' },
        promise: {
          en: 'Every GitHub Actions job in its own microVM, destroyed when it ends.',
          fr: 'Chaque job GitHub Actions dans sa propre microVM, détruite à la fin.',
        },
      },
      {
        id: 'lite',
        name: 'Spunto Lite',
        href: { en: 'https://lite.spunto.net/', fr: 'https://lite.spunto.net/fr' },
        kind: { en: 'one container, your machine', fr: 'un conteneur, votre machine' },
        promise: {
          en: 'The environment half of Spunto, in one container on your own machine.',
          fr: 'La moitié « environnements » de Spunto, dans un seul conteneur sur votre machine.',
        },
      },
      {
        id: 'cms',
        name: 'Spunto CMS',
        href: { en: 'https://cms.spunto.net/', fr: 'https://cms.spunto.net/fr' },
        kind: { en: 'a workspace with an API', fr: 'un espace de travail avec une API' },
        promise: {
          en: 'A Notion-style workspace whose content is also a headless CMS.',
          fr: 'Un espace de travail à la Notion dont le contenu est aussi un CMS headless.',
        },
      },
      {
        id: 'search',
        name: 'Spunto Search',
        href: { en: 'https://spunto.net/spunto-search', fr: 'https://spunto.net/fr/spunto-search' },
        kind: { en: 'the Elasticsearch API, small', fr: 'l’API Elasticsearch, en petit' },
        promise: {
          en: "Elasticsearch's API in a scratch container that starts in milliseconds.",
          fr: 'L’API d’Elasticsearch dans un conteneur scratch qui démarre en millisecondes.',
        },
      },
      {
        id: 'ds',
        name: '@spunto/design-system',
        href: { en: 'https://design.spunto.net/', fr: 'https://design.spunto.net/' },
        kind: { en: 'the material everything is made of', fr: 'la matière dont tout est fait' },
        promise: {
          en: 'The tokens and React primitives every Spunto surface is built from.',
          fr: 'Les tokens et les primitives React dont est fait chaque écran de Spunto.',
        },
      },
      {
        id: 'foyer',
        name: 'Tuppa',
        href: { en: 'https://tuppa.app/', fr: 'https://tuppa.app/' },
        kind: { en: 'a household kitchen', fr: 'la cuisine de la maison' },
        promise: {
          en: 'Menus, recipes and the pantry of a household kitchen, shared.',
          fr: 'Les menus, les recettes et le stock de la cuisine d’un foyer, à plusieurs.',
        },
      },
      {
        id: 'agents',
        name: 'Spunto Agents',
        href: { en: 'https://agents.spunto.net/', fr: 'https://agents.spunto.net/fr' },
        kind: { en: 'agents you can read', fr: "des agents qu'on lit" },
        promise: {
          en: 'Agents with instructions, a memory you read and decisions you approve; every run is a Spunto task.',
          fr: "Des agents avec des instructions, une mémoire qu'on lit et des décisions qu'on valide ; chaque passage est une tâche Spunto.",
        },
      },
      {
        id: 'traces',
        name: 'Spunto Traces',
        href: { en: 'https://traces.spunto.net/', fr: 'https://traces.spunto.net/fr' },
        kind: { en: 'traces, logs and metrics', fr: 'traces, logs et métriques' },
        promise: {
          en: 'OpenTelemetry traces, logs and metrics, browser sessions and their replay, stored in Parquet and read by DuckDB.',
          fr: 'Les traces, logs et métriques OpenTelemetry, les sessions des navigateurs et leur replay, stockés en Parquet et lus par DuckDB.',
        },
      },
      {
        id: 'boiler',
        name: 'Spunto Boiler',
        href: { en: 'https://boiler.spunto.net/', fr: 'https://boiler.spunto.net/' },
        kind: { en: 'React Server Components on Hono', fr: 'React Server Components sur Hono' },
        promise: {
          en: 'A Hono app whose pages are React Server Components, built by Vite.',
          fr: 'Une app Hono dont les pages sont des React Server Components, construite par Vite.',
        },
      },
    ] as { id: string; name: string; href: Words; kind: Words; promise: Words }[],
  },

  start: {
    title: { en: 'One line. *Your machine.*', fr: 'Une ligne. *Votre machine.*' },
    lede: {
      en: 'The installer checks the machine and says what is missing. Then sbx run.',
      fr: 'L’installeur vérifie la machine et dit ce qui manque. Puis sbx run.',
    },
    actions: [
      { label: { en: 'Read the docs', fr: 'Lire la doc' }, href: '/docs' },
      { label: { en: 'The repository', fr: 'Le dépôt' }, href: 'https://github.com/spuntodotnet/sandbox', variant: 'ghost' },
    ] as Action[],
  },
};

/** The bar and the footer (components/site-chrome.tsx), on every page but the docs' own frame. */
export const CHROME = {
  docs: { en: 'Docs', fr: 'Docs' },
  search: { en: 'Search', fr: 'Rechercher' },
  menu: { en: 'Menu', fr: 'Menu' },
  language: { en: 'Language', fr: 'Langue' },
  tagline: {
    en: 'Firecracker microVMs on your own machine. Open source, Apache-2.0: the engine of Spunto Cloud.',
    fr: 'Des microVM Firecracker sur votre propre machine. Open source, Apache-2.0 : le moteur de Spunto Cloud.',
  },
  columns: [
    {
      title: { en: 'Get started', fr: 'Pour commencer' },
      links: [
        { label: { en: 'Introduction', fr: 'Introduction' }, href: '/docs' },
        { label: { en: 'Quickstart', fr: 'Démarrage rapide' }, href: '/docs/quickstart' },
        { label: { en: 'Installation', fr: 'Installation' }, href: '/docs/installation' },
      ],
    },
    {
      title: { en: 'Reference', fr: 'Référence' },
      links: [
        { label: { en: 'CLI', fr: 'CLI' }, href: '/docs/cli' },
        { label: { en: 'TypeScript SDK', fr: 'SDK TypeScript' }, href: '/docs/sdk' },
        { label: { en: 'REST API', fr: 'API REST' }, href: '/docs/api' },
        { label: { en: 'Benchmarks', fr: 'Mesures' }, href: '/docs/benchmarks' },
      ],
    },
    {
      title: { en: 'Project', fr: 'Projet' },
      links: [
        { label: { en: 'GitHub', fr: 'GitHub' }, href: 'https://github.com/spuntodotnet/sandbox' },
        { label: { en: 'Spunto Cloud', fr: 'Spunto Cloud' }, href: 'https://spunto.net' },
        { label: { en: 'llms.txt', fr: 'llms.txt' }, href: '/llms.txt' },
      ],
    },
  ] as { title: Words; links: Action[] }[],
  license: { en: 'Apache-2.0 · built on Firecracker', fr: 'Apache-2.0 · construit sur Firecracker' },
};
