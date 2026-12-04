// The home page (/): an edition in the brand kit's vocabulary (`@spunto/brand-kit/home`), but ours. It changes
// here, without a release of the kit: the words (English and French; the site serves the English), the order of the
// sections, the figures — written out whole, each with its source. The kit only gives the sections and their drawing
// (hero, showcase, steps, facts, compare, pillars, faq… : `HomeSection`), the 3D modules (`scene`), the screens
// (`screen`) and the `sandbox` paint. The page checks it with the kit's `checkEdition` (both languages, sources,
// real modules): an error stops `vite build` (vite.config.ts), so the CI.
//
// Taken whole from the kit's « Moteur » edition (sandbox-2026-11-moteur, @spunto/brand-kit 0.17.0) on 2026-12-04,
// its figures quoted by id written out from the kit's FACT_BY_ID. The figures come from this repository (README.md
// « Measured », docs/content/docs/benchmarks.mdx): a figure that changes there changes here.
// `*stars*`: the words in the signal's colour.

import type { HomeEdition } from '@spunto/brand-kit/home';

export const HOME: HomeEdition = {
  id: 'sandbox-2026-11-moteur',
  name: 'Moteur',
  note:
    "The engine of Spunto Cloud, on one's own machine: the install line in the hero over the fleet (microVMs running, paused, forked), a terminal playing the quickstart at the measured speed, the five commands, the figures with where they were measured (a nested GCP VM; bare metal apart), why Firecracker, what a box is, what the machine needs, the SDK, the FAQ. Every word and figure from spuntodotnet/sandbox (README, docs/site). Left out: anything of Cloud's platform, an npm install of the SDK (not published yet), macOS and ARM.",
  product: 'sandbox',
  date: '2026-11-25',
  sections: [
    {
      id: 'hero',
      kind: 'hero',
      layout: 'split',
      theme: 'night',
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
      ],
      scene: { module: 'fleet' },
    },
    {
      id: 'session',
      kind: 'showcase',
      theme: 'paper',
      title: { en: 'Pause it. Resume it. *It carries on.*', fr: 'En pause. Reprise. *Elle continue.*' },
      stops: [
        {
          layout: 'wide',
          kicker: { en: 'sbx, in a terminal', fr: 'sbx, dans un terminal' },
          title: { en: 'A box that picks up *where it stopped*.', fr: 'Une boîte qui reprend *où elle en était*.' },
          text: {
            en:
              'sbx run makes a microVM from ubuntu:24.04, and a counter runs in it. sbx pause writes its RAM and stops it: nothing runs, nothing is lost. sbx resume brings the same process back, counting from where it was; sbx fork makes a second box with the same memory, counting too. Each output comes after as long as the command took when it was measured.',
            fr:
              'sbx run fait une microVM depuis ubuntu:24.04, et un compteur y tourne. sbx pause écrit sa RAM et l’arrête : plus rien ne tourne, rien n’est perdu. sbx resume ramène le même processus, qui compte depuis où il en était ; sbx fork fait une seconde boîte avec la même mémoire, qui compte aussi. Chaque sortie arrive après le temps que la commande a pris quand on l’a mesurée.',
          },
          screen: 'sandbox-terminal',
        },
      ],
    },
    {
      id: 'how',
      kind: 'steps',
      theme: 'night',
      title: { en: 'Five commands. *One microVM.*', fr: 'Cinq commandes. *Une microVM.*' },
      items: [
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
            en:
              'A command, a shell (sbx shell), a file in or out (sbx cp), one of its ports on your localhost (sbx port-forward).',
            fr:
              'Une commande, un shell (sbx shell), un fichier qui entre ou sort (sbx cp), un de ses ports sur votre localhost (sbx port-forward).',
          },
          command: 'sbx exec hello -- uname -a',
        },
        {
          title: { en: 'Pause it', fr: 'Mettez-la en pause' },
          text: {
            en:
              'Its RAM written, its VMM stopped: a paused box holds no memory and no CPU on the host, only its memory file on disk.',
            fr:
              'Sa RAM écrite, son VMM arrêté : une boîte en pause ne tient ni mémoire ni CPU sur la machine, seulement son fichier mémoire sur disque.',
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
            en:
              'A second VM, same memory, same processes, with its own disks from then on: what one writes, the other does not see.',
            fr:
              'Une seconde VM, même mémoire, mêmes processus, avec ses propres disques à partir de là : ce que l’une écrit, l’autre ne le voit pas.',
          },
          command: 'sbx fork hello --name hello-2',
        },
      ],
    },
    {
      id: 'measured',
      kind: 'facts',
      theme: 'paper',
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
          source:
            'spuntodotnet/sandbox @ ac4a9b8, README.md « Measured »; docs/content/docs/benchmarks.mdx (docs/site @ f0639c5) — GCP n2-standard-8, nested virtualization, a small box (1 vCPU, 2 GB), 2026-11-25',
        },
        {
          id: 'sandbox-pause',
          value: { en: '0.8 s', fr: '0,8 s' },
          label: {
            en: 'a pause: all of its RAM written, nothing runs',
            fr: 'une pause : toute sa RAM écrite, plus rien ne tourne',
          },
          source:
            'spuntodotnet/sandbox @ ac4a9b8, README.md « Measured »; docs/content/docs/benchmarks.mdx (docs/site @ f0639c5) — GCP n2-standard-8, nested virtualization, a small box (1 vCPU, 2 GB), 2026-11-25',
        },
        {
          id: 'sandbox-resume',
          value: { en: '0.34 s', fr: '0,34 s' },
          label: {
            en: 'a resume, every process where it was, until its agent answers',
            fr: 'une reprise, chaque processus où il en était, jusqu’à ce que son agent réponde',
          },
          source:
            'spuntodotnet/sandbox @ ac4a9b8, README.md « Measured »; docs/content/docs/benchmarks.mdx (docs/site @ f0639c5) (0.27 – 0.34 s) — GCP n2-standard-8, nested virtualization, a small box (1 vCPU, 2 GB), 2026-11-25',
        },
        {
          id: 'sandbox-fork',
          value: { en: '63 ms', fr: '63 ms' },
          label: {
            en: 'how long a fork pauses the box it copies',
            fr: 'le temps qu’un fork met en pause la boîte qu’il copie',
          },
          source:
            'spuntodotnet/sandbox @ ac4a9b8, README.md « Measured »; docs/content/docs/benchmarks.mdx (docs/site @ f0639c5) (39 – 77 ms) — GCP n2-standard-8, nested virtualization, a small box (1 vCPU, 2 GB), 2026-11-25',
        },
        {
          id: 'sandbox-fork-copy',
          value: { en: '1.2 s', fr: '1,2 s' },
          label: {
            en: 'until the copy runs, same memory, same processes',
            fr: 'jusqu’à ce que la copie tourne, même mémoire, mêmes processus',
          },
          source:
            'spuntodotnet/sandbox @ ac4a9b8, README.md « Measured »; docs/content/docs/benchmarks.mdx (docs/site @ f0639c5) (0.9 – 1.2 s) — GCP n2-standard-8, nested virtualization, a small box (1 vCPU, 2 GB), 2026-11-25',
        },
      ],
    },
    {
      id: 'metal',
      kind: 'facts',
      theme: 'night',
      title: { en: 'On Spunto Cloud’s *bare metal*.', fr: 'Sur les machines nues de *Spunto Cloud*.' },
      facts: [
        {
          id: 'sandbox-resume-metal',
          value: { en: '55–77 ms', fr: '55–77 ms' },
          label: { en: 'a resume on bare metal, daemon side', fr: 'une reprise sur machine nue, côté démon' },
          source:
            "spuntodotnet/sandbox @ ac4a9b8, README.md « Measured »; docs/content/docs/benchmarks.mdx (docs/site @ f0639c5) « Bare metal » — Spunto Cloud's bare-metal OVH server, the engine's MMDS and drives refreshed",
        },
        {
          id: 'sandbox-fork-disk',
          value: { en: '14 MB', fr: '14 Mo' },
          label: {
            en: "on disk for a fork's copy of a box holding 1.5 GB of RAM",
            fr: 'sur disque pour la copie d’une boîte qui tient 1,5 Go de RAM',
          },
          source:
            "docs/content/docs/benchmarks.mdx (docs/site @ f0639c5) « Bare metal » — Spunto Cloud's bare-metal OVH server",
        },
      ],
    },
    {
      id: 'why',
      kind: 'compare',
      theme: 'paper',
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
      ],
      source:
        'spuntodotnet/sandbox, docs/content/docs/benchmarks.mdx « Against QEMU » and design.mdx § 2 (docs/site @ f0639c5): Incus and Firecracker on the same bare-metal OVH server, the 27 ms being the daemon side of a first trial',
    },
    {
      id: 'box',
      kind: 'pillars',
      theme: 'night',
      title: { en: 'A box is *a microVM*, not a container.', fr: 'Une boîte est *une microVM*, pas un conteneur.' },
      items: [
        {
          illustration: 'sandbox',
          title: { en: 'Its own kernel', fr: 'Son propre noyau' },
          text: {
            en:
              'Ours, built reproducibly, with what Docker needs: Docker works inside. Its own disks, its own network namespace.',
            fr:
              'Le nôtre, construit de façon reproductible, avec ce qu’il faut à Docker : Docker marche dedans. Ses propres disques, son propre espace réseau.',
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
            en:
              'Pulled and unpacked inside a throwaway microVM: an image is an archive from anywhere, and the host never untars it.',
            fr:
              'Tirée et dépaquetée dans une microVM jetable : une image est une archive venue de n’importe où, et la machine ne la détare jamais.',
          },
        },
        {
          title: { en: 'Two disks, on ZFS', fr: 'Deux disques, sur ZFS' },
          text: {
            en:
              '/ is a copy-on-write clone of the image, /workspace is kept across rebuilds. A clone costs nothing; a box only takes what it writes.',
            fr:
              '/ est un clone copy-on-write de l’image, /workspace est gardé d’une reconstruction à l’autre. Un clone ne coûte rien ; une boîte ne prend que ce qu’elle écrit.',
          },
        },
        {
          title: { en: 'Out to the internet only', fr: 'Vers Internet, seulement' },
          text: {
            en:
              'No box reaches the host, another box, a private network or a cloud’s metadata server; outgoing SMTP is closed. Nothing comes in: sbx port-forward is how you reach a port.',
            fr:
              'Aucune boîte ne joint la machine, une autre boîte, un réseau privé ou le serveur de métadonnées d’un cloud ; le SMTP sortant est fermé. Rien n’entre : on joint un port par sbx port-forward.',
          },
        },
        {
          title: { en: 'Bounded', fr: 'Bornée' },
          text: {
            en:
              'A CPU quota and an equal weight per box, a network ceiling and equal shares when the uplink is full, and a box only starts if the machine has room for it — never one the OOM killer would take a minute later.',
            fr:
              'Un quota CPU et un poids égal par boîte, un plafond réseau et des parts égales quand le lien est plein, et une boîte ne démarre que si la machine a la place — jamais une que l’OOM killer prendrait une minute plus tard.',
          },
        },
      ],
    },
    {
      id: 'needs',
      kind: 'pillars',
      theme: 'paper',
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
            fr:
              'Ubuntu 22.04+, Debian 12+. D’autres marchent ; l’installeur ne connaît qu’apt pour les paquets manquants.',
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
            en:
              'The VMMs themselves run unprivileged, each jailed. The installer adds you to the spunto-sandbox group: sbx without sudo from your next login.',
            fr:
              'Les VMM eux-mêmes tournent sans privilèges, chacun en cellule. L’installeur vous ajoute au groupe spunto-sandbox : sbx sans sudo dès votre prochaine connexion.',
          },
        },
      ],
    },
    {
      id: 'sdk',
      kind: 'command',
      theme: 'night',
      title: { en: 'From code: *@spunto/sandbox*.', fr: 'Depuis le code : *@spunto/sandbox*.' },
      lede: {
        en:
          'The TypeScript SDK every sbx command is a call of. Node 22 or later, on the daemon’s unix socket — or another machine’s, with SBX_HOST and SBX_TOKEN. Underneath, a REST API with its OpenAPI spec.',
        fr:
          'Le SDK TypeScript dont chaque commande sbx est un appel. Node 22 ou plus, sur le socket unix du démon — ou celui d’une autre machine, avec SBX_HOST et SBX_TOKEN. Dessous, une API REST et sa spec OpenAPI.',
      },
      command: `import { Sandbox } from "@spunto/sandbox"

const box = await Sandbox.create({ image: "node:24" })
const { stdout } = await box.exec("node -v")
await box.pause()             // RAM kept, nothing running
await box.resume()            // same processes, back in milliseconds
const copy = await box.fork() // a second box, same memory`,
      prompt: false,
      caption: { en: 'agent.ts', fr: 'agent.ts' },
    },
    {
      id: 'faq',
      kind: 'faq',
      theme: 'paper',
      title: { en: 'Questions', fr: 'Questions' },
      items: [
        {
          q: { en: 'How is it different from Spunto Cloud?', fr: 'Quelle différence avec Spunto Cloud ?' },
          a: {
            en:
              'Spunto Cloud runs this engine on its own machines: the same microVMs, by the minute they run, a pause that stops the meter. It adds what a platform adds — an API and an MCP server for agents, a dashboard, projects, tasks delegated to coding agents, teams. Spunto Sandbox is the engine alone, on your hardware.',
            fr:
              'Spunto Cloud fait tourner ce moteur sur ses machines : les mêmes microVM, à la minute où elles tournent, une pause qui arrête le compteur. Il ajoute ce qu’ajoute une plateforme — une API et un serveur MCP pour les agents, un tableau de bord, des projets, des tâches confiées à des agents de code, des équipes. Spunto Sandbox, c’est le moteur seul, sur votre matériel.',
          },
        },
        {
          q: { en: 'Does it run on a cloud VM?', fr: 'Ça tourne sur une VM de cloud ?' },
          a: {
            en:
              'Yes, with nested virtualization (on GCP, --enable-nested-virtualization; most clouds have an equivalent, or a metal instance). The figures above were measured on one; bare metal is faster.',
            fr:
              'Oui, avec la virtualisation imbriquée (sur GCP, --enable-nested-virtualization ; la plupart des clouds ont un équivalent, ou une instance nue). Les chiffres plus haut ont été mesurés sur l’une d’elles ; sur machine nue, c’est plus rapide.',
          },
        },
        {
          q: { en: 'What does a paused box cost?', fr: 'Que coûte une boîte en pause ?' },
          a: {
            en:
              'No memory and no CPU on the host: only its memory file, on disk. A running box holds only what its guest touches, and what the guest frees goes back.',
            fr:
              'Ni mémoire ni CPU sur la machine : seulement son fichier mémoire, sur disque. Une boîte qui tourne ne tient que ce que son invité touche, et ce qu’il libère est rendu.',
          },
        },
        {
          q: { en: 'Can I run Docker in a box?', fr: 'Peut-on lancer Docker dans une boîte ?' },
          a: {
            en:
              'Yes. The guest kernel is ours, built with what Docker needs, all built in, and reproducibly: CI must produce exactly the pinned sha256 before it publishes.',
            fr:
              'Oui. Le noyau invité est le nôtre, construit avec ce qu’il faut à Docker, tout intégré, et de façon reproductible : la CI doit retrouver exactement le sha256 épinglé avant de le publier.',
          },
        },
        {
          q: { en: 'Who may use it?', fr: 'Qui peut s’en servir ?' },
          a: {
            en:
              'The API listens on /run/spunto-sandbox.sock, for root and the spunto-sandbox group: give that group as you would docker’s. Another machine reaches it on a TCP address with a token, behind TLS.',
            fr:
              'L’API écoute sur /run/spunto-sandbox.sock, pour root et le groupe spunto-sandbox : donnez ce groupe comme vous donneriez celui de docker. Une autre machine la joint sur une adresse TCP avec un jeton, derrière du TLS.',
          },
        },
        {
          q: { en: 'macOS? ARM?', fr: 'macOS ? ARM ?' },
          a: { en: 'Not yet: Linux on x86_64, with KVM.', fr: 'Pas encore : Linux sur x86_64, avec KVM.' },
        },
        {
          q: { en: 'Is it really open source?', fr: 'C’est vraiment open source ?' },
          a: {
            en:
              'Apache-2.0, built on Firecracker. It is the code that runs Spunto Cloud in production — written there first — with a daemon, a CLI and an SDK around it so that it runs on your machine without the rest of Spunto.',
            fr:
              'Apache-2.0, construit sur Firecracker. C’est le code qui fait tourner Spunto Cloud en production — écrit là d’abord —, avec un démon, une CLI et un SDK autour pour qu’il tourne sur votre machine sans le reste de Spunto.',
          },
        },
      ],
    },
    {
      id: 'family',
      kind: 'family',
      theme: 'night',
      title: { en: 'Same universe, *different tools*.', fr: 'Même univers, *outils différents*.' },
      lede: {
        en: 'Spunto Sandbox is the engine of Spunto Cloud. The rest of the family, each in its own colours.',
        fr: 'Spunto Sandbox est le moteur de Spunto Cloud. Le reste de la famille, chacun dans ses couleurs.',
      },
      products: ['cloud', 'desktop', 'ci', 'lite', 'cms', 'search', 'ds', 'foyer', 'agents', 'traces', 'boiler'],
    },
    {
      id: 'start',
      kind: 'cta',
      theme: 'signal',
      title: { en: 'One line. *Your machine.*', fr: 'Une ligne. *Votre machine.*' },
      lede: {
        en: 'The installer checks the machine and says what is missing. Then sbx run.',
        fr: 'L’installeur vérifie la machine et dit ce qui manque. Puis sbx run.',
      },
      actions: [
        { label: { en: 'Read the docs', fr: 'Lire la doc' }, href: '/docs' },
        {
          label: { en: 'The repository', fr: 'Le dépôt' },
          href: 'https://github.com/spuntodotnet/sandbox',
          variant: 'ghost',
        },
      ],
    },
  ],
};
